// Esteira contínua: a Factory anda sozinha do card ready até o pull request. Só o merge é de uma pessoa.
// A cada ciclo (SUPER_FACTORY_ESTEIRA_MIN, padrão 2 min), sem modelo e sem gastar nada para decidir:
// 1. aplica o padrão dos pedidos de decisão vencidos (reversível; dispensa de critério nunca vence sozinha);
// 2. respeita a pausa do provedor do modelo e o teto de tokens do dia (retoma sozinha quando passam);
// 3. devolve para ready os cards parados por AMBIENTE (sandbox, Docker, rede, teto do dia, disjuntor), com espera crescente
//    e no máximo 3 vezes por card; card recusado pela triagem (critério vago, segredo, pedido perigoso) nunca volta sozinho;
// 4. dispara a onda com os cards ready de cada repositório, até o limite de execuções simultâneas
//    (SUPER_FACTORY_ESTEIRA_SIMULTANEOS, padrão 3), com revisão automática dos PRs. Repositório com o disjuntor em teste
//    recebe uma execução por vez; com o disjuntor aberto, nenhuma.
// Liga e desliga pelo Chief (ferramenta esteira) ou por SUPER_FACTORY_ESTEIRA=sim no .env; o que a pessoa escolhe no chat vale mais.

import { lerCardCompleto, moverCard, planejarOndaDeCards } from './cards.ts'
import { gastoDoDia, lerTetos } from './custo.ts'
import { resolverVencidos } from './decisoes.ts'
import { chaveDoRepositorio, situacaoDoCircuito } from './disjuntor.ts'
import { pausaAtiva } from './pausa-do-modelo.ts'
import { atualizarEstado, lerEstado, type FabricaEstado } from './store.ts'

export type ConfigDaEsteira = { intervaloMin: number; simultaneos: number; devolucoes: number }

export type EstadoDaEsteira = {
  /** null: vale o .env (SUPER_FACTORY_ESTEIRA). */
  ligada: boolean | null
  alteradaPor: string | null
  alteradaEm: string | null
  ultimoCiclo: string | null
  ultimaNota: string | null
  /** Devoluções automáticas por card (blocked → ready), para a espera crescer e parar depois de N. */
  devolvidos: Record<string, { n: number; em: string }>
  /** Repositório cuja onda foi recusada (sandbox, triagem…): espera antes de tentar de novo, para não repetir a conferência a cada ciclo. */
  esperas: Record<string, { n: number; ate: string; motivo: string }>
  /** Cards que a esteira já mandou para uma onda e ainda esperam vaga em ready: ocupam vaga até começar ou desistir. */
  admitidos?: Record<string, { em: string; repositorio: string }>
  /**
   * Filtro escolhido no chat (owner/repo, forma canônica). Ausente ou null: ninguém escolheu (vale o .env).
   * Lista vazia: a pessoa escolheu TODOS, e isso vale mais que o .env. Os repositórios de fora ficam como estão.
   */
  repositorios?: string[] | null
}

export const ESTADO_INICIAL: EstadoDaEsteira = { ligada: null, alteradaPor: null, alteradaEm: null, ultimoCiclo: null, ultimaNota: null, devolvidos: {}, esperas: {} }

const ESPERAS_MIN = [15, 60, 240]
const PARADO_HA_MUITO_MS = 3 * 3_600_000

export function lerConfigDaEsteira(env: Record<string, string | undefined> = process.env): ConfigDaEsteira {
  const num = (v: string | undefined, padrao: number, min: number, max: number) => {
    const n = Number(v)
    return v !== undefined && v.trim() !== '' && Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : padrao
  }
  return { intervaloMin: num(env.SUPER_FACTORY_ESTEIRA_MIN, 2, 1, 60), simultaneos: num(env.SUPER_FACTORY_ESTEIRA_SIMULTANEOS, 3, 1, 5), devolucoes: 3 }
}

export function estadoDaEsteira(estado: FabricaEstado = lerEstado()): EstadoDaEsteira {
  return { ...ESTADO_INICIAL, ...(estado.esteira ?? {}) }
}

export function esteiraLigada(estado: FabricaEstado = lerEstado(), env: Record<string, string | undefined> = process.env): boolean {
  const e = estadoDaEsteira(estado)
  return e.ligada ?? /^(sim|1|true|ligada)$/i.test(env.SUPER_FACTORY_ESTEIRA?.trim() ?? '')
}

/**
 * Liga ou desliga, em nome de uma pessoa. repositorios: undefined mantém o filtro atual; [] tira o filtro (todos);
 * uma lista restringe a esteira a esses repositórios.
 */
export function ligarEsteira(ligada: boolean, por: string, agora: Date = new Date(), repositorios?: string[]): EstadoDaEsteira {
  let saida = ESTADO_INICIAL
  atualizarEstado((e) => {
    const atual = estadoDaEsteira(e)
    // [] é escolha explícita (todos) e fica gravada como [], para não cair de volta no filtro do .env.
    const filtro = repositorios === undefined ? (atual.repositorios ?? null) : [...new Set(repositorios.map(chaveDoRepositorio))]
    saida = { ...atual, ligada, alteradaPor: por.slice(0, 60), alteradaEm: agora.toISOString(), repositorios: filtro }
    return { ...e, esteira: saida }
  })
  return saida
}

/** Os repositórios que a esteira atende: o que a pessoa escolheu no chat, senão SUPER_FACTORY_ESTEIRA_REPOSITORIOS, senão todos (null). */
export function repositoriosDaEsteira(estado: FabricaEstado = lerEstado(), env: Record<string, string | undefined> = process.env): string[] | null {
  const doChat = estadoDaEsteira(estado).repositorios
  // Escolhido no chat vale mais que o .env, inclusive a escolha "todos" (lista vazia).
  if (Array.isArray(doChat)) return doChat.length ? doChat : null
  const doEnv = (env.SUPER_FACTORY_ESTEIRA_REPOSITORIOS ?? '').split(/[,\s]+/).map((r) => r.trim()).filter(Boolean).map(chaveDoRepositorio)
  return doEnv.length ? doEnv : null
}

function atende(filtro: string[] | null, repositorio: string): boolean {
  return !filtro || filtro.includes(chaveDoRepositorio(repositorio))
}

// Paradas que são do ambiente, e não do card: voltam a valer quando o ambiente se acerta.
const AMBIENTE = /Isso é do ambiente|O Docker não respondeu|não existe neste servidor|imagem do sandbox|não consegui (?:abrir|falar com) o sandbox|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|Falha de rede|tempo esgotado|Teto de tokens do dia|^Disjuntor aberto/i

/** O motivo é de ambiente (vale devolver o card para ready depois de esperar)? Triagem e falha de teste nunca são. */
export function paradaDeAmbiente(motivo: string | null | undefined): boolean {
  return AMBIENTE.test((motivo ?? '').trim())
}

export type ResumoDoCiclo = {
  ligada: boolean
  parado: string | null
  vencidos: number
  devolvidos: string[]
  disparos: Array<{ repositorio: string; cardIds: string[]; ok: boolean; nota: string }>
  emAndamento: number
  nota: string
}

export type DepsDaEsteira = {
  /** Dispara a onda (o mesmo caminho do iniciarOnda: preflight, tetos, pausa e disjuntor valem). */
  disparar: (entrada: { cardIds: string[]; repositorio: string }) => Promise<{ ok: boolean; nota: string }>
  config?: ConfigDaEsteira
  tetoDoDiaAtingido?: () => boolean
  agora?: Date
  env?: Record<string, string | undefined>
}

function tetoDoDiaPadrao(): boolean {
  const tetos = lerTetos()
  return tetos.dia > 0 && gastoDoDia() >= tetos.dia
}

/**
 * Cards que ocupam vaga: em build/qa com sinal recente, ou admitidos pela esteira numa onda e ainda esperando em ready
 * (a onda roda poucos por vez; os outros ficam reservados até abrir vaga). Reserva feita à mão, sem disparo, não conta.
 */
function ocupados(estado: FabricaEstado, agora: Date, repositorio?: string): number {
  const admitidos = estadoDaEsteira(estado).admitidos ?? {}
  return estado.cards.filter((c) => {
    if (repositorio && chaveDoRepositorio(c.repositorio) !== repositorio) return false
    const run = Object.values(estado.runs).find((r) => r.card.id === c.id)
    // Execução que não dá sinal há horas (servidor reiniciou no meio) não ocupa vaga para sempre.
    if (c.coluna === 'build' || c.coluna === 'qa') return !run || agora.getTime() - Date.parse(run.atualizadoEm) < PARADO_HA_MUITO_MS
    const adm = admitidos[c.id]
    return c.coluna === 'ready' && c.onda !== null && adm !== undefined && agora.getTime() - Date.parse(adm.em) < PARADO_HA_MUITO_MS
  }).length
}

/** A execução já enviou a branch (ou tentou abrir o PR)? Refazer do zero colidiria com a branch remota: fica para uma pessoa. */
function jaEntregou(estado: FabricaEstado, cardId: string): boolean {
  const run = Object.values(estado.runs).find((r) => r.card.id === cardId)
  return Boolean(run && (run.entrega || run.trilha.some((e) => e.estagio === 'delivery')))
}

/** Um ciclo da esteira. Não usa modelo; quem gasta é a onda que ele dispara, com as travas de sempre. */
export async function cicloDaEsteira(deps: DepsDaEsteira): Promise<ResumoDoCiclo> {
  const agora = deps.agora ?? new Date()
  const config = deps.config ?? lerConfigDaEsteira(deps.env)
  const resumo: ResumoDoCiclo = { ligada: esteiraLigada(lerEstado(), deps.env), parado: null, vencidos: 0, devolvidos: [], disparos: [], emAndamento: 0, nota: '' }
  const fechar = (nota: string): ResumoDoCiclo => {
    resumo.nota = nota
    atualizarEstado((e) => ({ ...e, esteira: { ...estadoDaEsteira(e), ultimoCiclo: agora.toISOString(), ultimaNota: nota.slice(0, 400) } }))
    return resumo
  }
  if (!resumo.ligada) return { ...resumo, nota: 'Esteira desligada.' }

  // 1. Decisões vencidas: vale o padrão reversível.
  resumo.vencidos = resolverVencidos(agora).length

  // 2. Pausa do modelo e teto do dia: nada começa, e a esteira retoma sozinha quando passam.
  const pausa = pausaAtiva(lerEstado(), agora)
  if (pausa) return fechar(`Modelo em pausa até ${pausa.ate.slice(0, 16).replace('T', ' ')} UTC: nada começa antes disso.`)
  if ((deps.tetoDoDiaAtingido ?? tetoDoDiaPadrao)()) return fechar('Teto de tokens do dia atingido: a esteira retoma amanhã.')

  // 3. Devolve para ready o que parou por ambiente, com espera crescente.
  let estado = lerEstado()
  const memoria = estadoDaEsteira(estado)
  const filtro = repositoriosDaEsteira(estado, deps.env)
  for (const card of estado.cards.filter((c) => c.coluna === 'blocked' && atende(filtro, c.repositorio))) {
    const motivo = lerCardCompleto(card.id, estado)?.execucao?.motivo ?? null
    if (!paradaDeAmbiente(motivo) || jaEntregou(estado, card.id)) continue
    const antes = memoria.devolvidos[card.id]
    const n = antes?.n ?? 0
    if (n >= config.devolucoes) continue
    const espera = (ESPERAS_MIN[Math.min(n, ESPERAS_MIN.length - 1)] ?? 15) * 60_000
    // A espera conta da última parada (ou da última devolução, se for mais recente): parou de novo, espera de novo.
    const parouEm = Object.values(estado.runs).find((r) => r.card.id === card.id)?.atualizadoEm
    const desde = Math.max(Date.parse(antes?.em ?? '') || 0, Date.parse(parouEm ?? '') || 0) || agora.getTime()
    if (agora.getTime() - desde < espera) continue
    const r = moverCard(card.id, 'ready', `Esteira: parada de ambiente, tentativa ${n + 1} de ${config.devolucoes}`)
    if (!r.ok) continue
    resumo.devolvidos.push(card.id)
    atualizarEstado((e) => {
      const m = estadoDaEsteira(e)
      return { ...e, esteira: { ...m, devolvidos: { ...m.devolvidos, [card.id]: { n: n + 1, em: agora.toISOString() } } } }
    })
  }

  // 4. Dispara a onda com os cards ready, por repositório, até as vagas acabarem.
  estado = lerEstado()
  resumo.emAndamento = ocupados(estado, agora)
  let vagas = config.simultaneos - resumo.emAndamento
  if (vagas <= 0) return fechar(`${resumo.emAndamento} execução(ões) em andamento: sem vaga neste ciclo.`)
  // Repositório fora do filtro: a esteira não toca (nem dispara, nem devolve). Os cards dele ficam como estão.
  const prontos = estado.cards.filter((c) => c.coluna === 'ready' && atende(filtro, c.repositorio)).sort((a, b) => Number(a.id.slice(2)) - Number(b.id.slice(2)))
  const repos = [...new Map(prontos.map((c) => [chaveDoRepositorio(c.repositorio), c.repositorio])).entries()]
  for (const [chave, repositorio] of repos) {
    if (vagas <= 0) break
    const espera = estadoDaEsteira(lerEstado()).esperas[chave]
    if (espera && Date.parse(espera.ate) > agora.getTime()) continue
    const situacao = situacaoDoCircuito(repositorio, lerEstado(), agora)
    if (situacao === 'aberto') continue
    // Em teste: uma execução por vez, e só se nenhuma do repositório já estiver rodando ou admitida esperando vaga.
    if (situacao === 'em-teste' && ocupados(lerEstado(), agora, chave) > 0) continue
    const limite = situacao === 'em-teste' ? 1 : Math.min(vagas, 5)
    const plano = planejarOndaDeCards({ repositorio, limite, reservar: false }, lerEstado())
    if (plano.cardIds.length === 0) continue
    const r = await deps.disparar({ cardIds: plano.cardIds, repositorio })
    resumo.disparos.push({ repositorio, cardIds: plano.cardIds, ok: r.ok, nota: r.nota.slice(0, 300) })
    atualizarEstado((e) => {
      const m = estadoDaEsteira(e)
      const esperas = { ...m.esperas }
      const admitidos = { ...(m.admitidos ?? {}) }
      if (r.ok) {
        delete esperas[chave]
        for (const id of plano.cardIds) admitidos[id] = { em: agora.toISOString(), repositorio: chave }
      } else {
        const n = (m.esperas[chave]?.n ?? 0) + 1
        esperas[chave] = { n, ate: new Date(agora.getTime() + (ESPERAS_MIN[Math.min(n - 1, ESPERAS_MIN.length - 1)] ?? 15) * 60_000).toISOString(), motivo: r.nota.slice(0, 200) }
      }
      // Admissões antigas (o card já começou, terminou ou saiu de ready) não precisam ficar guardadas.
      for (const [id, a] of Object.entries(admitidos)) if (agora.getTime() - Date.parse(a.em) >= PARADO_HA_MUITO_MS || !e.cards.some((c) => c.id === id && c.coluna === 'ready')) if (!plano.cardIds.includes(id)) delete admitidos[id]
      return { ...e, esteira: { ...m, esperas, admitidos } }
    })
    if (r.ok) vagas -= plano.cardIds.length
  }
  const partes = [
    resumo.vencidos ? `${resumo.vencidos} decisão(ões) vencida(s) com o padrão aplicado` : '',
    resumo.devolvidos.length ? `devolvidos para ready: ${resumo.devolvidos.join(', ')}` : '',
    resumo.disparos.length ? resumo.disparos.map((d) => `${d.ok ? 'onda iniciada' : 'onda recusada'} em ${d.repositorio} (${d.cardIds.join(', ')})${d.ok ? '' : `: ${d.nota}`}`).join('; ') : 'nenhum card ready para iniciar',
  ].filter(Boolean)
  return fechar(`${partes.join('. ')}.`)
}

/** Resumo legível para o Chief e para lerOnda. */
export function resumoDaEsteira(estado: FabricaEstado = lerEstado(), env: Record<string, string | undefined> = process.env): string {
  const e = estadoDaEsteira(estado)
  const config = lerConfigDaEsteira(env)
  if (!esteiraLigada(estado, env)) return 'Esteira desligada: os cards só começam quando alguém pede (iniciarOnda). Ligue com a ferramenta esteira, a pedido da pessoa.'
  const esperas = Object.entries(e.esperas).filter(([, v]) => Date.parse(v.ate) > Date.now())
  const filtro = repositoriosDaEsteira(estado, env)
  return `Esteira ligada${e.alteradaPor ? ` (por ${e.alteradaPor})` : ''}${filtro ? `, só em ${filtro.join(', ')}` : ', em todos os repositórios do quadro'}: a cada ${config.intervaloMin} min, até ${config.simultaneos} execução(ões) ao mesmo tempo, do ready ao PR. Só o merge é de uma pessoa.${e.ultimoCiclo ? ` Último ciclo ${e.ultimoCiclo.slice(0, 16).replace('T', ' ')} UTC: ${e.ultimaNota ?? ''}` : ''}${esperas.length ? ` Em espera: ${esperas.map(([r, v]) => `${r} até ${v.ate.slice(11, 16)} UTC (${v.motivo.slice(0, 80)})`).join('; ')}.` : ''}`
}
