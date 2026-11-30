// Pausa automática quando o provedor do modelo recusa por limite (gasto, cota, saldo, rate limit, sobrecarga).
// - Não é falha do repositório: o disjuntor não conta, e o card volta para ready em vez de blocked.
// - Enquanto a pausa vale, nenhum card novo começa (nem pela onda, nem pelo workflow): nada gasta.
// - A pausa termina sozinha na hora de retorno que o provedor informou; sem hora, numa espera curta.
// - Uma pessoa (ou o Chief, a pedido dela) pode liberar antes, por exemplo depois de aumentar o limite.

import { parar } from './pipeline.ts'
import { atualizarEstado, lerEstado, type FabricaEstado } from './store.ts'
import type { Estado } from './schemas.ts'

export type PausaDoModelo = { ate: string; motivo: string; desde: string; origem: 'gasto' | 'ritmo' | 'sobrecarga' }

export const PREFIXO_DA_PAUSA = 'Limite do provedor do modelo'

// Frases das respostas de erro dos provedores. Duas forças:
// - FORTES: só aparecem em resposta de API de modelo; valem até numa mensagem sem estrutura.
// - As demais (billing, rate limit, overloaded…) só contam quando o erro veio da chamada à API
//   (APICallError/RetryError com statusCode): uma variável BILLING_MODE ausente ou um teste de rate limit não pausam nada.
const FORTE = /regain access on|credit balance is too low|insufficient_quota|exceeded your current quota|rate_limit_error|overloaded_error|specified API usage limits/i
const GASTO = /usage limits?|regain access|credit balance is too low|insufficient[_ ]quota|exceeded your current quota|quota exceeded|insufficient (?:balance|credits)|billing|spend(?:ing)? limit|payment required|RESOURCE_EXHAUSTED/i
const RITMO = /rate[_ ]limit|too many requests|requests per (?:minute|day)|tokens per minute/i
const SOBRECARGA = /overloaded(?:_error)?|server is overloaded|temporarily unavailable due to high (?:demand|load)/i
const STATUS_DE_LIMITE = new Set([402, 429, 529])

/** Texto de um motivo já gravado ou de uma mensagem crua: só o prefixo da Factory ou uma frase forte de provedor. */
export function ehLimiteDoModelo(motivo: string | null | undefined): boolean {
  const t = motivo ?? ''
  return t.startsWith(PREFIXO_DA_PAUSA) || FORTE.test(t)
}

type Falha = { name?: unknown; message?: unknown; statusCode?: unknown; responseBody?: unknown; cause?: unknown; lastError?: unknown; errors?: unknown }

/** Percorre o erro e as causas (cause, lastError, errors) até uma profundidade pequena. */
function cadeia(erro: unknown): Falha[] {
  const saida: Falha[] = []
  const fila: Array<[unknown, number]> = [[erro, 0]]
  while (fila.length && saida.length < 12) {
    const [x, n] = fila.shift()!
    if (!x || typeof x !== 'object' || saida.includes(x as Falha)) continue
    const f = x as Falha
    saida.push(f)
    if (n >= 4) continue
    fila.push([f.cause, n + 1], [f.lastError, n + 1])
    if (Array.isArray(f.errors)) for (const e of f.errors.slice(-3)) fila.push([e, n + 1])
  }
  return saida
}

/** O erro LANÇADO é uma recusa de limite do provedor do modelo? Devolve o texto a usar, ou null. */
export function limiteDoProvedor(erro: unknown): string | null {
  const elos = cadeia(erro)
  const textos = elos.map((f) => [typeof f.message === 'string' ? f.message : '', typeof f.responseBody === 'string' ? f.responseBody.slice(0, 2000) : ''].join(' ')).join(' ')
  const principal = erro instanceof Error ? erro.message : typeof erro === 'string' ? erro : textos
  // Veio da chamada à API: tem statusCode, ou é um erro do AI SDK (APICallError, RetryError).
  const daApi = elos.some((f) => typeof f.statusCode === 'number' || (typeof f.name === 'string' && /^AI_(APICall|Retry)Error$|APICallError|RetryError/.test(f.name)))
  if (daApi) {
    const status = elos.map((f) => f.statusCode).find((c): c is number => typeof c === 'number' && STATUS_DE_LIMITE.has(c))
    if (status !== undefined || GASTO.test(textos) || RITMO.test(textos) || SOBRECARGA.test(textos)) return `${principal}${textos.includes(principal) ? '' : ` ${textos}`}`.trim().slice(0, 1200)
    return null
  }
  return FORTE.test(textos) || FORTE.test(principal) ? principal : null
}

function origemDe(motivo: string): PausaDoModelo['origem'] {
  if (GASTO.test(motivo)) return 'gasto'
  if (SOBRECARGA.test(motivo)) return 'sobrecarga'
  return 'ritmo'
}

/** Espera padrão quando o provedor não diz a hora: gasto/saldo pede alguém mexer, então espera mais. */
export const ESPERA_PADRAO_MS: Record<PausaDoModelo['origem'], number> = { gasto: 30 * 60_000, ritmo: 2 * 60_000, sobrecarga: 5 * 60_000 }
const MAXIMO_MS = 40 * 86_400_000

/** Lê a hora de retorno da mensagem do provedor, se houver. */
export function horaDeRetorno(motivo: string, agora: Date): Date | null {
  const valida = (d: Date) => (Number.isFinite(d.getTime()) && d.getTime() > agora.getTime() && d.getTime() - agora.getTime() <= MAXIMO_MS ? d : null)
  // Anthropic: "You will regain access on 2026-12-01 at 00:00 UTC."
  const regain = motivo.match(/(\d{4}-\d{2}-\d{2})\s*(?:at|às|as)?\s*(\d{2}:\d{2})(?::(\d{2}))?\s*UTC/i)
  if (regain) {
    const d = valida(new Date(`${regain[1]}T${regain[2]}:${regain[3] ?? '00'}Z`))
    if (d) return d
  }
  const iso = motivo.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/)
  if (iso) {
    const d = valida(new Date(iso[0]))
    if (d) return d
  }
  // "retry after 20 seconds", "try again in 1m30s", "Retry-After: 45": soma todos os componentes da duração.
  const depois = motivo.match(/(?:retry[- ]after|try again in|tente de novo em)\s*:?\s*((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|segundos?|minutes?|mins?|minutos?|hours?|horas?|h|m|s)?\s*(?:,|and|e)?\s*)+)/i)
  if (depois) {
    let ms = 0
    for (const parte of depois[1]!.matchAll(/(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|segundos?|minutes?|mins?|minutos?|hours?|horas?|h|m|s)?/gi)) {
      const n = Number(parte[1])
      const u = (parte[2] ?? 's').toLowerCase()
      ms += u === 'ms' || u.startsWith('milli') ? n : u.startsWith('h') ? n * 3_600_000 : u === 'm' || u.startsWith('min') ? n * 60_000 : n * 1000
    }
    const d = valida(new Date(agora.getTime() + Math.max(ms, 1000)))
    if (d) return d
  }
  return null
}

function hhmm(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`
}

/** Pausa em vigor (já expirada devolve null: termina sozinha). */
export function pausaAtiva(estado: FabricaEstado = lerEstado(), agora: Date = new Date()): PausaDoModelo | null {
  const p = estado.pausaDoModelo
  if (!p) return null
  return Date.parse(p.ate) > agora.getTime() ? p : null
}

/** Texto do bloqueio para quem tenta iniciar durante a pausa (null se não há pausa). */
export function bloqueioDaPausa(estado: FabricaEstado = lerEstado(), agora: Date = new Date()): string | null {
  const p = pausaAtiva(estado, agora)
  if (!p) return null
  return `${PREFIXO_DA_PAUSA}: em pausa até ${hhmm(p.ate)} (${p.origem === 'gasto' ? 'limite de gasto, cota ou saldo' : p.origem === 'sobrecarga' ? 'provedor sobrecarregado' : 'limite de ritmo'}). Nenhum card começa antes disso, para não gastar nem contar como falha; a pausa termina sozinha. Se o limite já foi aumentado, libere com liberarPausaDoModelo.`
}

/**
 * Registra (ou estende) a pausa a partir da mensagem do provedor e devolve o motivo reescrito para o card.
 * A pausa nunca encurta: duas paradas seguidas ficam com a hora mais distante.
 */
export function registrarLimiteDoModelo(motivoBruto: string, agora: Date = new Date()): { motivo: string; pausa: PausaDoModelo } {
  const origem = origemDe(motivoBruto)
  const ate = (horaDeRetorno(motivoBruto, agora) ?? new Date(agora.getTime() + ESPERA_PADRAO_MS[origem])).toISOString()
  let pausa: PausaDoModelo = { ate, motivo: motivoBruto.slice(0, 400), desde: agora.toISOString(), origem }
  atualizarEstado((e) => {
    const atual = pausaAtiva(e, agora)
    if (atual && Date.parse(atual.ate) >= Date.parse(ate)) pausa = atual
    return { ...e, pausaDoModelo: pausa }
  })
  const motivo = `${PREFIXO_DA_PAUSA}: o modelo recusou por limite e a Factory pausou novos cards até ${hhmm(pausa.ate)}. Não é falha do repositório (o disjuntor não conta) e o card voltou para ready, para rodar de novo depois da pausa. Resposta do provedor: ${motivoBruto.slice(0, 300)}`
  return { motivo, pausa }
}

/** Libera a pausa antes da hora (por exemplo, depois de aumentar o limite no console do provedor). */
export function liberarPausaDoModelo(agora: Date = new Date()): { ok: boolean; nota: string } {
  const p = pausaAtiva(lerEstado(), agora)
  if (!p) return { ok: false, nota: 'Não há pausa do modelo em vigor.' }
  atualizarEstado((e) => ({ ...e, pausaDoModelo: null }))
  return { ok: true, nota: `Pausa liberada (ia até ${hhmm(p.ate)}). Se o limite continuar, o próximo card pausa de novo sozinho, sem contar como falha.` }
}

/**
 * Para a execução por um erro LANÇADO numa fase (a chamada ao modelo, a rede, o provedor).
 * Limite do provedor vira pausa e o card volta para ready; qualquer outro erro para como sempre (blocked).
 * Nunca olhe a saída dos testes aqui: só o erro lançado, com a estrutura dele, decide.
 */
export function pararPorErro(estado: Estado, erro: unknown, ensaio: boolean, agora: Date = new Date()): Estado {
  const mensagem = erro instanceof Error ? erro.message : typeof erro === 'string' ? erro : 'A fase falhou.'
  // Já parado (triagem, segredo, pedido perigoso): mantém como está.
  if (estado.parado) return estado
  const limite = ensaio ? null : limiteDoProvedor(erro)
  if (!limite) return parar(estado, mensagem)
  const { motivo } = registrarLimiteDoModelo(limite, agora)
  return paraReady(parar(estado, motivo))
}

/**
 * Parado sem culpa do card: volta para ready, para a próxima onda o pegar depois da pausa.
 * Um card que a triagem já tinha bloqueado continua bloqueado. A onda (card.onda) fica, para a visão da onda
 * mostrar o card; o planejamento o trata como livre (cardLiberadoPelaPausa).
 */
export function paraReady(estado: Estado): Estado {
  return { ...estado, card: { ...estado.card, coluna: 'ready' } }
}

/** Card em ready, reservado por uma onda, cuja execução parou pela pausa do modelo: livre para a próxima onda. */
export function cardLiberadoPelaPausa(motivoDaExecucao: string | null | undefined): boolean {
  return (motivoDaExecucao ?? '').startsWith(PREFIXO_DA_PAUSA)
}
