// Testes da esteira contínua: do ready ao PR sem ninguém pedir. Sem rede, sem modelo, sem Docker: o disparo é falso.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const diretorio = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-check-esteira-'))
process.env.FACTORY_STATE_PATH = path.join(diretorio, 'state.json')
for (const nome of ['SUPER_FACTORY_ESTEIRA', 'SUPER_FACTORY_ESTEIRA_MIN', 'SUPER_FACTORY_ESTEIRA_SIMULTANEOS', 'SUPER_FACTORY_DISJUNTOR_SEGUIDAS', 'SUPER_FACTORY_DISJUNTOR_HORA', 'SUPER_FACTORY_DISJUNTOR_AUTO_MIN']) delete process.env[nome]

const es = await import('../factory/esteira.ts')
const dj = await import('../factory/disjuntor.ts')
const d = await import('../factory/decisoes.ts')
const { contextoInicial } = await import('../factory/autonomo.ts')
const { parar } = await import('../factory/pipeline.ts')
const { lerEstado, atualizarEstado, persistir } = await import('../factory/store.ts')

// O estado nasce com cards de exemplo; a esteira começa de um quadro vazio aqui.
atualizarEstado((s) => ({ ...s, cards: [], runs: {} }))

const T = new Date('2026-12-01T12:00:00Z')
const em = (min: number) => new Date(T.getTime() + min * 60_000)
const config = { intervaloMin: 2, simultaneos: 3, devolucoes: 3 }

// Pedidos diferentes de verdade (a duplicata seria pulada pelo planejamento).
const temas = ['filtro de pedidos por data', 'exportação de clientes em CSV', 'paginação da lista de notas', 'busca de produtos por código', 'cancelamento de assinatura', 'relatório de vendas por mês']
let usados = 0
function novoCard(repositorio: string): string {
  const tema = temas[usados++ % temas.length]!
  const est = contextoInicial({ titulo: `Ajustar ${tema} (${usados})`, descricao: `Corrigir o fluxo de ${tema} na API, que hoje falha com dados válidos.`, criterios: `O endpoint de ${tema} devolve 200 com dados válidos.`, provedor: 'github', repositorio, branchBase: 'main' }).estado
  assert.equal(est.parado, false, `o pedido de teste passa na triagem (${tema})`)
  persistir(est)
  return est.card.id
}
function coluna(id: string) {
  return lerEstado().cards.find((c) => c.id === id)!.coluna
}

type Disparo = { cardIds: string[]; repositorio: string }
const disparos: Disparo[] = []
// O disparo falso faz o que a onda faria: reserva os cards e os põe em build.
function disparo(ok = true) {
  return async (e: Disparo) => {
    disparos.push(e)
    // A execução acabou de começar: dá sinal "agora" (o relógio do teste anda semanas à frente do relógio real).
    if (ok) atualizarEstado((s) => ({ ...s, cards: s.cards.map((c) => (e.cardIds.includes(c.id) ? { ...c, coluna: 'build' as const, onda: 9 } : c)), runs: Object.fromEntries(Object.entries(s.runs).map(([k, r]) => [k, e.cardIds.includes(r.card.id) ? { ...r, atualizadoEm: '9999-12-31T00:00:00.000Z' } : r])) }))
    return { ok, nota: ok ? 'onda iniciada' : 'BLOCKED: a imagem do sandbox não existe neste servidor.' }
  }
}
const semTeto = () => false

// ---------- desligada: não faz nada ----------
{
  const a = novoCard('acme/loja')
  assert.equal(es.esteiraLigada(lerEstado(), {}), false)
  assert.equal(es.esteiraLigada(lerEstado(), { SUPER_FACTORY_ESTEIRA: 'sim' }), true, 'o .env liga')
  const r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: T, env: {} })
  assert.equal(r.ligada, false)
  assert.equal(disparos.length, 0)
  assert.equal(coluna(a), 'ready')
  // o que a pessoa escolhe no chat vale mais que o .env
  es.ligarEsteira(false, 'Ana', T)
  assert.equal(es.esteiraLigada(lerEstado(), { SUPER_FACTORY_ESTEIRA: 'sim' }), false)
  es.ligarEsteira(true, 'Ana', T)
  assert.equal(es.esteiraLigada(lerEstado(), {}), true)
}

// ---------- ligada: dispara os ready por repositório, até as vagas ----------
{
  const b = novoCard('acme/loja')
  const c = novoCard('acme/loja')
  const outro = novoCard('acme/blog')
  const r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: T, env: {} })
  assert.equal(r.disparos.length, 1, 'três vagas: a loja leva as três')
  assert.equal(r.disparos[0]!.repositorio, 'acme/loja')
  assert.equal(r.disparos[0]!.cardIds.length, 3)
  assert.equal(coluna(b), 'build')
  assert.equal(coluna(c), 'build')
  assert.equal(coluna(outro), 'ready', 'sem vaga para o blog neste ciclo')
  // próximo ciclo: três em andamento, nenhuma vaga
  const r2 = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(2), env: {} })
  assert.equal(r2.emAndamento, 3)
  assert.equal(r2.disparos.length, 0)
  assert.match(r2.nota, /sem vaga/)
  // os três terminam com PR (review): abre vaga e o blog roda
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna === 'build' ? { ...x, coluna: 'review' as const } : x)) }))
  const r3 = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(4), env: {} })
  assert.deepEqual(r3.disparos.map((x) => x.repositorio), ['acme/blog'])
  assert.equal(coluna(outro), 'build')
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna === 'build' ? { ...x, coluna: 'review' as const } : x)) }))
}

// ---------- pausa do modelo e teto do dia: nada começa ----------
{
  const p = novoCard('acme/loja')
  atualizarEstado((s) => ({ ...s, pausaDoModelo: { ate: em(30).toISOString(), motivo: 'x', desde: T.toISOString(), origem: 'gasto' } }))
  let r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(5), env: {} })
  assert.match(r.nota, /Modelo em pausa até 2026-12-01 12:30 UTC/)
  assert.equal(coluna(p), 'ready')
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: () => true, agora: em(31), env: {} })
  assert.match(r.nota, /Teto de tokens do dia/)
  assert.equal(coluna(p), 'ready')
  // passada a pausa e sem teto, segue
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(31), env: {} })
  assert.equal(coluna(p), 'build')
  atualizarEstado((s) => ({ ...s, pausaDoModelo: null, cards: s.cards.map((x) => (x.coluna === 'build' ? { ...x, coluna: 'review' as const } : x)) }))
}

// ---------- devolve para ready o que parou por ambiente; a triagem e o teste vermelho, nunca ----------
{
  const amb = novoCard('acme/loja')
  const teste = novoCard('acme/loja')
  const parado = (id: string, motivo: string, quando: Date) => {
    const run = Object.values(lerEstado().runs).find((r) => r.card.id === id)!
    // Cada rodada é uma execução nova: parte de não parada (parar não regrava uma execução já parada).
    persistir({ ...parar({ ...run, parado: false, motivo: null }, motivo), atualizadoEm: quando.toISOString() })
  }
  parado(amb, 'A imagem do sandbox não tem "pip". Isso é do ambiente, não do card: construa a imagem.', em(40))
  parado(teste, 'Os testes do repositório falharam depois de 2 tentativas.', em(40))
  assert.equal(coluna(amb), 'blocked')
  assert.equal(es.paradaDeAmbiente('O Docker não respondeu: connect ENOENT'), true)
  assert.equal(es.paradaDeAmbiente('Sem condição observável: Funciona bem'), false)
  assert.equal(es.paradaDeAmbiente('Os testes do repositório falharam.'), false)
  // antes de 15 min: espera
  let r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(50), env: {} })
  assert.equal(r.devolvidos.length, 0)
  // depois de 15 min: volta e roda
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(56), env: {} })
  assert.deepEqual(r.devolvidos, [amb])
  assert.equal(coluna(amb), 'build', 'devolvido e já disparado no mesmo ciclo')
  assert.equal(coluna(teste), 'blocked', 'teste vermelho não é ambiente: espera uma pessoa')
  // para de novo por ambiente: a próxima devolução espera 60 min, e depois da terceira não volta mais
  for (const [n, espera] of [[2, 60], [3, 240]] as const) {
    const base = 60 + n * 1000
    parado(amb, 'O Docker não respondeu: connect ENOENT /var/run/docker.sock', em(base))
    r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(base + espera - 1), env: {} })
    assert.equal(r.devolvidos.length, 0, `tentativa ${n}: ainda esperando`)
    r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(base + espera + 1), env: {} })
    assert.deepEqual(r.devolvidos, [amb], `tentativa ${n}: devolvido`)
  }
  parado(amb, 'O Docker não respondeu: connect ENOENT /var/run/docker.sock', em(9000))
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(20_000), env: {} })
  assert.equal(r.devolvidos.length, 0, 'depois de três devoluções, fica para uma pessoa')
  assert.equal(coluna(amb), 'blocked')
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna === 'build' ? { ...x, coluna: 'review' as const } : x)) }))
}

// ---------- onda recusada (sandbox): o repositório espera antes de tentar de novo ----------
{
  const k = novoCard('acme/sem-imagem')
  disparos.length = 0
  let r = await es.cicloDaEsteira({ disparar: disparo(false), config, tetoDoDiaAtingido: semTeto, agora: em(30_000), env: {} })
  assert.equal(r.disparos[0]!.ok, false)
  assert.equal(coluna(k), 'ready')
  r = await es.cicloDaEsteira({ disparar: disparo(false), config, tetoDoDiaAtingido: semTeto, agora: em(30_005), env: {} })
  assert.equal(r.disparos.length, 0, 'não repete a conferência a cada ciclo')
  assert.match(es.resumoDaEsteira(lerEstado(), {}), /Em espera: acme\/sem-imagem/)
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(30_016), env: {} })
  assert.equal(r.disparos[0]!.ok, true, 'passada a espera, tenta de novo')
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna === 'build' ? { ...x, coluna: 'review' as const } : x)) }))
}

// ---------- disjuntor: aberto não recebe nada; em teste, uma execução por vez ----------
{
  const R = 'acme/quebrado'
  const x1 = novoCard(R)
  const x2 = novoCard(R)
  const cfgDj = { seguidas: 1, hora: 0, autoMin: 15 }
  const quando = em(40_000)
  dj.registrarDesfecho({ repositorio: R, cardId: 'C-velho', ok: false, motivo: 'Os testes falharam.' }, cfgDj, quando)
  process.env.SUPER_FACTORY_DISJUNTOR_AUTO_MIN = '15'
  let r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: new Date(quando.getTime() + 5 * 60_000), env: {} })
  assert.equal(r.disparos.length, 0, 'circuito aberto: nada começa')
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: new Date(quando.getTime() + 16 * 60_000), env: {} })
  assert.equal(r.disparos.length, 1)
  assert.equal(r.disparos[0]!.cardIds.length, 1, 'em teste: um card só')
  assert.equal([coluna(x1), coluna(x2)].filter((c) => c === 'build').length, 1)
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: new Date(quando.getTime() + 18 * 60_000), env: {} })
  assert.equal(r.disparos.length, 0, 'com o teste rodando, não manda outro')
  // o teste admitido ainda esperando vaga em ready também segura o segundo
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((c) => (c.coluna === 'build' && c.repositorio === R ? { ...c, coluna: 'ready' as const } : c)) }))
  r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: new Date(quando.getTime() + 19 * 60_000), env: {} })
  assert.equal(r.disparos.length, 0, 'admitido em ready conta como teste em andamento')
  delete process.env.SUPER_FACTORY_DISJUNTOR_AUTO_MIN
}

// ---------- admitidos esperando vaga na onda ocupam vaga (não estoura o limite) ----------
{
  // Quadro limpo: o que sobrou dos blocos anteriores vai para review.
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna !== 'blocked' ? { ...x, coluna: 'review' as const } : x)) }))
  const ids = [novoCard('acme/fila'), novoCard('acme/fila'), novoCard('acme/fila'), novoCard('acme/fila')]
  // A onda real reserva todos e só começa alguns: aqui nenhum sai de ready ainda.
  const reserva = async (e: Disparo) => {
    disparos.push(e)
    atualizarEstado((s) => ({ ...s, cards: s.cards.map((c) => (e.cardIds.includes(c.id) ? { ...c, onda: 21 } : c)) }))
    return { ok: true, nota: 'onda iniciada' }
  }
  let r = await es.cicloDaEsteira({ disparar: reserva, config, tetoDoDiaAtingido: semTeto, agora: em(60_000), env: {} })
  assert.equal(r.disparos[0]?.cardIds.length, 3, 'três vagas')
  r = await es.cicloDaEsteira({ disparar: reserva, config, tetoDoDiaAtingido: semTeto, agora: em(60_002), env: {} })
  assert.equal(r.emAndamento, 3, 'os admitidos ainda em ready contam como ocupados')
  assert.equal(r.disparos.length, 0, 'não abre outra onda por cima')
  // um começa e termina: abre uma vaga e o quarto entra
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((c) => (c.id === ids[0] ? { ...c, coluna: 'review' as const } : c)) }))
  r = await es.cicloDaEsteira({ disparar: reserva, config, tetoDoDiaAtingido: semTeto, agora: em(60_004), env: {} })
  assert.deepEqual(r.disparos.map((x) => x.cardIds), [[ids[3]]])
  // reserva feita à mão (sem a esteira) não ocupa vaga
  const mao = novoCard('acme/fila')
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((c) => (ids.includes(c.id) ? { ...c, coluna: 'review' as const, onda: null } : c.id === mao ? { ...c, onda: 30 } : c)) }))
  r = await es.cicloDaEsteira({ disparar: reserva, config, tetoDoDiaAtingido: semTeto, agora: em(60_006), env: {} })
  assert.equal(r.emAndamento, 0)
}

// ---------- card que já enviou a branch não volta sozinho (refazer colidiria com a branch remota) ----------
{
  const e1 = novoCard('acme/entrega')
  const run = Object.values(lerEstado().runs).find((r) => r.card.id === e1)!
  const enviado = { ...run, trilha: [...run.trilha, { sequencia: 99, runId: run.runId, em: em(70_000).toISOString(), estagio: 'delivery' as const, tipo: 'observed' as const, resumo: 'Branch factory/x enviada.', ator: 'factory' }] }
  persistir({ ...parar(enviado, 'Não consegui abrir o PR: fetch failed'), atualizadoEm: em(70_000).toISOString() })
  assert.equal(es.paradaDeAmbiente('Não consegui abrir o PR: fetch failed'), true)
  const r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(71_000), env: {} })
  assert.equal(r.devolvidos.includes(e1), false)
  assert.equal(coluna(e1), 'blocked', 'fica para uma pessoa')
}

// ---------- decisão vencida: vale o padrão, sem ninguém responder ----------
{
  const p = d.abrirPedido({ pergunta: 'Priorizar a exportação antes da busca?', opcoes: [{ oQue: 'Exportação primeiro', custo: 'A busca espera um dia.', reversivel: true }], custoDeNaoFazer: 'Nada muda.', recomendada: 'A', porque: 'Pedido do cliente.', padrao: { opcao: 'A', prazoHoras: 2 }, naoMedido: 'Uso real da busca.' }, em(50_000))
  assert.equal(p.ok, true, p.nota)
  assert.equal(Date.parse(p.pedido!.padrao!.vence) - em(50_000).getTime(), 2 * 3_600_000, 'prazo em horas')
  const r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(50_000 + 121), env: {} })
  assert.ok(r.vencidos >= 1)
  assert.equal((lerEstado().decisoes ?? []).find((x) => x.id === p.pedido!.id)?.estado, 'padrao-aplicado')
  assert.equal(d.abrirPedido({ pergunta: 'Outra?', opcoes: [{ oQue: 'Sim', custo: 'pouco', reversivel: true }], custoDeNaoFazer: 'nada', recomendada: 'A', porque: 'x', padrao: { opcao: 'A', prazoHoras: 0 }, naoMedido: 'x' }).ok, false, 'prazo em horas de 1 a 720')
}

// ---------- filtro de repositórios: a esteira só toca os escolhidos ----------
{
  atualizarEstado((s) => ({ ...s, cards: s.cards.map((x) => (x.coluna !== 'blocked' ? { ...x, coluna: 'review' as const } : x)) }))
  const fde = novoCard('juliopessan/FDE-OS')
  const outro = novoCard('acme/widgets')
  es.ligarEsteira(true, 'Julio Pessan', em(80_000), ['https://github.com/JulioPessan/FDE-OS'])
  assert.deepEqual(es.repositoriosDaEsteira(lerEstado(), {}), ['juliopessan/fde-os'], 'forma canônica, aceita o endereço do navegador')
  const r = await es.cicloDaEsteira({ disparar: disparo(), config, tetoDoDiaAtingido: semTeto, agora: em(80_001), env: {} })
  assert.deepEqual(r.disparos.map((d) => d.repositorio), ['juliopessan/FDE-OS'])
  assert.equal(coluna(fde), 'build')
  assert.equal(coluna(outro), 'ready', 'fora do filtro: fica como está')
  assert.match(es.resumoDaEsteira(lerEstado(), {}), /só em juliopessan\/fde-os/)
  // desligar e religar sem lista mantém o filtro; lista vazia volta para todos
  es.ligarEsteira(false, 'Julio Pessan', em(80_002))
  es.ligarEsteira(true, 'Julio Pessan', em(80_003))
  assert.deepEqual(es.repositoriosDaEsteira(lerEstado(), {}), ['juliopessan/fde-os'])
  es.ligarEsteira(true, 'Julio Pessan', em(80_004), [])
  assert.equal(es.repositoriosDaEsteira(lerEstado(), {}), null)
  // "todos", escolhido no chat, vale mais que o filtro do .env
  assert.equal(es.repositoriosDaEsteira(lerEstado(), { SUPER_FACTORY_ESTEIRA_REPOSITORIOS: 'acme/a, acme/b' }), null, 'limpar o filtro no chat prevalece sobre o .env')
  es.ligarEsteira(false, 'Julio Pessan', em(80_004))
  es.ligarEsteira(true, 'Julio Pessan', em(80_004))
  assert.equal(es.repositoriosDaEsteira(lerEstado(), { SUPER_FACTORY_ESTEIRA_REPOSITORIOS: 'acme/a' }), null, 'desligar e religar mantém a escolha "todos"')
  // o .env vale quando ninguém escolheu no chat
  atualizarEstado((s) => ({ ...s, esteira: { ...es.estadoDaEsteira(s), repositorios: null } }))
  assert.deepEqual(es.repositoriosDaEsteira(lerEstado(), { SUPER_FACTORY_ESTEIRA_REPOSITORIOS: 'acme/a, acme/b' }), ['acme/a', 'acme/b'])
  es.ligarEsteira(true, 'Ana', em(80_005))
}

// ---------- o estado guarda a esteira ----------
{
  const e = es.estadoDaEsteira(lerEstado())
  assert.equal(e.ligada, true)
  assert.equal(e.alteradaPor, 'Ana')
  assert.ok(e.ultimoCiclo)
  assert.match(es.resumoDaEsteira(lerEstado(), {}), /^Esteira ligada \(por Ana\), em todos os repositórios do quadro: a cada 2 min, até 3 execução/)
}

fs.rmSync(diretorio, { recursive: true, force: true })
console.log('check-esteira: ok')
