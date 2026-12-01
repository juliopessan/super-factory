// Testes do que veio da análise da Fábrica (DeskLabs): resultado por critério em cinco estados, pedido de decisão e disjuntor.
// Arquivo à parte do check.ts (limite de análise do TypeScript). Sem rede, sem modelo, sem Docker.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { EntradaDoPedido } from '../factory/decisoes.ts'

const diretorio = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-check-fabrica-'))
process.env.FACTORY_STATE_PATH = path.join(diretorio, 'state.json')
for (const nome of ['SUPER_FACTORY_DISJUNTOR_SEGUIDAS', 'SUPER_FACTORY_DISJUNTOR_HORA']) delete process.env[nome]
// Os testes antigos do disjuntor são do modo manual (só uma pessoa retoma); o automático tem bloco próprio, com relógio explícito.
process.env.SUPER_FACTORY_DISJUNTOR_AUTO_MIN = '0'

const d = await import('../factory/decisoes.ts')
const dj = await import('../factory/disjuntor.ts')
const cr = await import('../factory/criterios.ts')
const { lerCardCompleto, editarCard, planejarOndaDeCards } = await import('../factory/cards.ts')
const { visaoDaOnda } = await import('../factory/ondas.ts')
const { prepararOnda } = await import('../factory/preparar-onda.ts')
const { lerEstado, atualizarEstado } = await import('../factory/store.ts')
const pz = await import('../factory/pausa-do-modelo.ts')
const { contextoInicial } = await import('../factory/autonomo.ts')

const T0 = new Date('2026-11-26T10:00:00Z')
const depois = (min: number) => new Date(T0.getTime() + min * 60_000)

function entrada(mudar: Partial<EntradaDoPedido> = {}): EntradaDoPedido {
  return {
  pergunta: 'Priorizar o filtro de datas antes do onboarding?',
  opcoes: [
    { oQue: 'Filtro de datas primeiro', custo: 'O onboarding espera uma semana.', reversivel: true },
    { oQue: 'Reescrever a API de pedidos', custo: 'Duas semanas e migração de dados.', reversivel: false },
  ],
  custoDeNaoFazer: 'O bug segue em produção.',
  recomendada: 'A',
  porque: 'Quem usa a API perde dados todo dia.',
  padrao: { opcao: 'A', prazoDias: 3 },
  naoMedido: 'Quantos clientes usam o intervalo sem hora.',
  ...mudar,
  }
}

// ---------- pedido de decisão ----------
{
  const r = d.abrirPedido(entrada(), T0)
  assert.ok(r.ok && r.pedido, r.nota)
  const p = r.pedido!
  assert.match(p.id, /^D-\d+$/)
  assert.deepEqual(p.opcoes.map((o) => o.rotulo), ['A', 'B', 'C'])
  assert.equal(p.opcoes[2]!.oQue, 'Não fazer', '"não fazer" entra sozinho, como a última opção')
  assert.equal(p.opcoes[2]!.custo, 'O bug segue em produção.', 'e também tem custo')
  assert.equal(p.padrao?.opcao, 'A')
  assert.equal(p.padrao?.vence, depois(3 * 24 * 60).toISOString(), 'o prazo do padrão conta em dias')
  assert.equal(p.estado, 'aberto')

  // recusas
  const nao = (mudar: Partial<EntradaDoPedido>, re: RegExp) => { const x = d.abrirPedido(entrada(mudar), T0); assert.equal(x.ok, false); assert.match(x.nota, re) }
  nao({ naoMedido: '' }, /Não medido/)
  nao({ naoMedido: 'x' }, /Não medido/)
  nao({ padrao: undefined }, /padrão é obrigatório/)
  nao({ padrao: { opcao: 'B', prazoDias: 3 } }, /reversível/)
  nao({ padrao: { opcao: 'Z', prazoDias: 3 } }, /não é uma das opções/)
  nao({ padrao: { opcao: 'A', prazoDias: 90 } }, /1 a 30 dias/)
  nao({ recomendada: 'K' }, /não é uma das opções/)
  nao({ porque: 'curto' }, /razão/)
  nao({ opcoes: [{ oQue: 'Fazer o merge agora mesmo', custo: 'Nenhum custo aparente.', reversivel: true }] }, /guarda/)
  nao({ pergunta: 'Podemos aprovar e fazer o deploy hoje?' }, /guarda/)
  nao({ opcoes: [{ oQue: 'Opção sem custo', custo: '', reversivel: true }] }, /custo/)
  nao({ opcoes: [] }, /1 a 4 opções/)
  nao({ pergunta: 'curta' }, /pergunta/)

  // resposta: só pessoa
  for (const papel of ['Chief', 'factory', 'Super Factory', 'agent', 'bot', 'claude']) {
    const x = d.responderPedido(p.id, 'A', papel, undefined, depois(1))
    assert.equal(x.ok, false, `${papel} não responde por uma pessoa`)
    assert.match(x.nota, /pessoa/)
  }
  assert.equal(d.responderPedido(p.id, 'Z', 'Júlio', undefined, depois(1)).ok, false, 'opção inexistente')
  const ok = d.responderPedido(p.id, 'a', 'Júlio', 'Pode ser.', depois(2))
  assert.ok(ok.ok)
  assert.equal(ok.pedido?.estado, 'respondido')
  assert.equal(ok.pedido?.decididoPor, 'Júlio')
  assert.equal(d.responderPedido(p.id, 'A', 'Júlio', undefined, depois(3)).ok, false, 'não responde duas vezes')
  assert.equal(d.listarPedidos({ estado: 'aberto' }).length, 0)

  // prazo vencido: só registra o padrão, nunca executa nada
  const r2 = d.abrirPedido(entrada({ pergunta: 'Qual banco usar nos testes da API de pedidos?' }), T0)
  assert.equal(d.resolverVencidos(depois(60)).length, 0, 'antes do prazo nada muda')
  const venc = d.resolverVencidos(depois(4 * 24 * 60))
  assert.deepEqual(venc.map((x) => x.id), [r2.pedido!.id])
  assert.equal(venc[0]!.estado, 'padrao-aplicado')
  assert.equal(venc[0]!.escolha, 'A')
  assert.equal(venc[0]!.decididoPor, 'padrão por prazo')
  assert.match(venc[0]!.nota ?? '', /Nada foi executado/)
  assert.equal(d.resolverVencidos(depois(5 * 24 * 60)).length, 0, 'e não repete')

  // nenhuma opção reversível: o prazo não corre
  const so = d.abrirPedido(entrada({ opcoes: [{ oQue: 'Migrar o banco de uma vez', custo: 'Sem volta depois de migrar.', reversivel: false }], padrao: undefined, pergunta: 'Migrar o banco de pedidos agora ou esperar?' }), T0)
  // "não fazer" é sempre reversível, então o padrão continua obrigatório
  assert.equal(so.ok, false)
  assert.match(so.nota, /padrão é obrigatório/)

  // cancelar
  const r3 = d.abrirPedido(entrada({ pergunta: 'Documentar a API de pedidos em português?' }), T0)
  assert.equal(d.cancelarPedido(r3.pedido!.id, 'Chief').ok, false)
  assert.equal(d.cancelarPedido(r3.pedido!.id, 'Júlio').pedido?.estado, 'cancelado')
}

// ---------- cinco estados por critério ----------
{
  // o construtor só PROPÕE "não se aplica"
  const mapa = cr.lerMapaDeCriterios('Terminei.\nCRITERIO 1: tests/filtro.test.js\nCRITERIO 2: não se aplica - o endpoint já valida isso\nCRITERIO 3: nenhum')
  assert.deepEqual(mapa.map((m) => m.n), [1, 2, 3])
  assert.deepEqual(mapa[1]!.testes, [])
  assert.equal(mapa[1]!.proposta?.tipo, 'nao-se-aplica')
  assert.match(mapa[1]!.proposta?.motivo ?? '', /endpoint já valida/)
  assert.equal(mapa[0]!.proposta, undefined)
  assert.equal(cr.lerMapaDeCriterios('CRITERIO 1: Decidido diferente: cobrimos por contrato')[0]!.proposta?.tipo, 'decidido-diferente')

  const checks = [{ nome: 'testes-no-sandbox', resultado: 'PASS' as const, comando: 'npm test', evidencia: 'ok' }]
  const medido = cr.resultadoPorCriterio({ criterios: ['a', 'b', 'c'], mapa, arquivosMudados: ['tests/filtro.test.js'], checks, parado: false, motivo: null })
  assert.deepEqual(medido.map((m) => m.status), ['PASS', 'NOT_RUN', 'NOT_RUN'])
  assert.match(medido[1]!.evidencia, /propôs "não se aplica".*só vale com a decisão de uma pessoa/)
  assert.ok(medido.every((m) => m.status !== ('N_A' as string) && m.status !== ('DECIDIDO' as string)), 'o sandbox nunca produz N_A nem DECIDIDO')

  // card do quadro: duas decisões de pessoa mudam o que se lê
  const estado = lerEstado()
  const card = estado.cards.find((c) => c.id === 'C-1')!
  assert.equal(card.criterios.length, 2)
  const antes = lerCardCompleto('C-1')!
  assert.deepEqual(antes.criterios.map((c) => c.status), ['NOT_RUN', 'NOT_RUN'])

  const a = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 1, textoDoCriterio: card.criterios[0]!, motivo: 'O endpoint já recusa isso na camada de validação.' }, T0)
  assert.ok(a.ok && a.pedido)
  assert.equal(a.pedido!.tipo, 'criterio')
  assert.equal(a.pedido!.padrao?.opcao, 'C', 'o padrão de um pedido de critério é manter')
  assert.equal(d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 1, textoDoCriterio: card.criterios[0]!, motivo: 'Outro motivo qualquer aqui.' }, T0).pedido?.id, a.pedido!.id, 'não duplica pedido aberto')
  assert.equal(d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: null, criterio: 2, textoDoCriterio: 'x', motivo: 'Vamos ignorar o teste desse caso.' }, T0).ok, false, 'motivo que toca em guarda é recusado')
  // sem decisão, nada muda
  assert.deepEqual(lerCardCompleto('C-1')!.criterios.map((c) => c.status), ['NOT_RUN', 'NOT_RUN'])
  // o prazo vence: o padrão é manter, o critério continua exigido
  d.resolverVencidos(depois(8 * 24 * 60))
  assert.equal(d.listarPedidos({ estado: 'padrao-aplicado' }).some((p) => p.id === a.pedido!.id), true)
  assert.deepEqual(lerCardCompleto('C-1')!.criterios.map((c) => c.status), ['NOT_RUN', 'NOT_RUN'], 'vencer o prazo nunca dispensa critério')

  // uma pessoa decide
  const b = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 1, textoDoCriterio: card.criterios[0]!, motivo: 'O endpoint já recusa isso na camada de validação.' }, depois(9 * 24 * 60))
  assert.notEqual(b.pedido!.id, a.pedido!.id, 'depois de fechado, abre outro')
  assert.equal(d.responderPedido(b.pedido!.id, 'A', 'Chief').ok, false)
  const resp = d.responderPedido(b.pedido!.id, 'A', 'Júlio', 'Validado na camada de entrada.', depois(9 * 24 * 60 + 5))
  assert.equal(resp.efeito, 'nao-se-aplica')
  const c2 = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 2, textoDoCriterio: card.criterios[1]!, motivo: 'Cobrimos por teste de contrato fora deste repositório.' }, depois(9 * 24 * 60))
  assert.equal(d.responderPedido(c2.pedido!.id, 'B', 'Júlio', undefined, depois(9 * 24 * 60 + 6)).efeito, 'decidido-diferente')
  const lido = lerCardCompleto('C-1')!
  assert.deepEqual(lido.criterios.map((c) => c.status), ['N_A', 'DECIDIDO'])
  assert.match(lido.criterios[0]!.evidencia, /Não se aplica, por decisão de Júlio \(D-\d+\): Validado na camada de entrada\. Resultado medido antes da decisão: NOT_RUN/)
  assert.match(lido.criterios[1]!.evidencia, /Decidido diferente/)
  assert.equal(lido.criterios[0]!.decisaoId, b.pedido!.id)
  assert.equal(cr.contagemDosCriterios(lido.criterios), '1 N_A, 1 DECIDIDO')
  assert.equal(cr.contagemDosCriterios([{ status: 'PASS' }, { status: 'N_A' }, { status: 'FAIL' }]), '1 PASS, 1 FAIL, 1 N_A')

  // a visão da onda também mostra
  atualizarEstado((e) => ({ ...e, cards: e.cards.map((c) => (c.id === 'C-1' ? { ...c, onda: 7 } : c)) }))
  const onda = visaoDaOnda(7)!
  assert.deepEqual(onda.cards[0]!.criterios.map((c) => c.status), ['N_A', 'DECIDIDO'])
  assert.equal(onda.cards[0]!.contagemDeCriterios, '1 N_A, 1 DECIDIDO')
  // e o que o sandbox gravou na execução não muda (a decisão é uma camada de leitura)
  assert.equal(JSON.stringify(lerEstado().runs).includes('N_A'), false)

  // (revisão do PR) o histórico de pedidos é limitado, mas a decisão de critério não sai dele por idade
  for (let i = 0; i < 210; i++) {
    const x = d.abrirPedido(entrada({ pergunta: `Pergunta de enchimento número ${i} sobre a API?` }), depois(10_000 + i))
    assert.ok(x.ok, x.nota)
    d.cancelarPedido(x.pedido!.id, 'Júlio')
  }
  assert.ok((lerEstado().decisoes ?? []).filter((p) => p.estado === 'cancelado').length <= 201, 'o histórico comum continua limitado (a poda roda a cada pedido novo)')
  assert.deepEqual(lerCardCompleto('C-1')!.criterios.map((c) => c.status), ['N_A', 'DECIDIDO'], 'a decisão de critério sobrevive à poda')

  // (revisão do PR) o card muda o critério: a decisão sobre o texto antigo não vale para o novo, e o pedido pendente não se responde
  const pend = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 2, textoDoCriterio: card.criterios[1]!, motivo: 'Cobrimos por teste de contrato fora deste repositório.' }, depois(20_000))
  assert.ok(pend.ok && pend.pedido!.estado === 'aberto')
  const editado = editarCard('C-1', { criterios: [card.criterios[0]!, 'O filtro aceita datas com fuso horário explícito.'] })
  assert.ok(editado.ok, editado.nota)
  assert.deepEqual(lerCardCompleto('C-1')!.criterios.map((c) => c.status), ['N_A', 'NOT_RUN'], 'o requisito novo não herda o DECIDIDO do antigo; o critério 1, que não mudou, segue N_A')
  const tarde = d.responderPedido(pend.pedido!.id, 'A', 'Júlio', undefined, depois(20_001))
  assert.equal(tarde.ok, false)
  assert.match(tarde.nota, /mudou.*outro requisito/)
  assert.equal(d.listarPedidos({ estado: 'aberto' }).some((p) => p.id === pend.pedido!.id), true, 'segue aberto até alguém cancelar')
  d.cancelarPedido(pend.pedido!.id, 'Júlio')
  // reescrever só os espaços do mesmo critério não invalida a decisão
  editarCard('C-1', { criterios: [`  ${card.criterios[0]!.replace(/ /g, '  ')} `, 'O filtro aceita datas com fuso horário explícito.'] })
  assert.equal(lerCardCompleto('C-1')!.criterios[0]!.status, 'N_A')

  // (revisão do PR) responder "manter" depois de uma dispensa apaga a dispensa: vale a última resposta
  const m1 = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 1, textoDoCriterio: card.criterios[0]!, motivo: 'Reconsiderei: o critério vale, falta o teste.' }, depois(30_000))
  assert.ok(m1.ok && m1.pedido!.id !== b.pedido!.id)
  assert.equal(d.responderPedido(m1.pedido!.id, 'C', 'Júlio', 'Vale, falta o teste.', depois(30_001)).efeito, 'manter')
  assert.equal(lerCardCompleto('C-1')!.criterios[0]!.status, 'NOT_RUN', 'o "manter" posterior apaga a dispensa anterior')
  assert.equal(JSON.stringify(lerCardCompleto('C-1')!.criterios).includes('N_A'), false)

  // (revisão do PR) quem responde por papel da Factory, com variações de separador e nome de exibição, é recusado
  const outro = d.abrirPedidoDeCriterio({ cardId: 'C-1', repositorio: card.repositorio, criterio: 1, textoDoCriterio: card.criterios[0]!, motivo: 'Mudei de ideia de novo, não se aplica.' }, depois(40_000))
  for (const papel of ['chief-of-staff', 'Chief of Staff', 'chief_of_staff', 'Construtor', 'Reprodutor', 'Improver', 'PR Review', 'Super-Factory', 'architect', 'integrations', 'Arquiteto', 'Segurança', 'ci-bot', 'review-agent', '   ', 'Claude']) {
    assert.equal(d.responderPedido(outro.pedido!.id, 'A', papel, undefined, depois(40_001)).ok, false, `${papel} não é uma pessoa`)
    assert.equal(d.cancelarPedido(outro.pedido!.id, papel).ok, false, `${papel} não cancela`)
  }
  for (const pessoa of ['Júlio Pessan', 'Ana', 'José da Silva', 'Chiefe']) assert.equal(d.autorValido(pessoa), pessoa, `${pessoa} é uma pessoa`)
  d.cancelarPedido(outro.pedido!.id, 'Júlio')
}

// ---------- disjuntor ----------
{
  assert.deepEqual(dj.lerConfigDoDisjuntor({}), { seguidas: 3, hora: 5, autoMin: 15 }, 'por padrão retoma sozinho em 15 min')
  assert.deepEqual(dj.lerConfigDoDisjuntor({ SUPER_FACTORY_DISJUNTOR_SEGUIDAS: '0', SUPER_FACTORY_DISJUNTOR_HORA: 'abc', SUPER_FACTORY_DISJUNTOR_AUTO_MIN: '9999' }), { seguidas: 0, hora: 5, autoMin: 240 })
  const cfg = dj.lerConfigDoDisjuntor()
  assert.equal(cfg.autoMin, 0, 'AUTO_MIN=0: modo manual')
  const R = 'acme/pedidos'
  const falha = (cardId: string, min: number, motivo = 'Os testes falharam.') => dj.registrarDesfecho({ repositorio: R, cardId, ok: false, motivo }, cfg, depois(min))

  assert.equal(dj.registrarDesfecho({ repositorio: null, cardId: 'C-1', ok: false }, cfg, T0), null, 'sem repositório não há circuito')
  assert.equal(dj.bloqueioDoDisjuntor(R), null)
  const f1 = falha('C-1', 0)!
  assert.equal(f1.aberto, false)
  assert.equal(f1.circuito.falhasSeguidas, 1)
  // parar por teto ou pelo próprio disjuntor não conta
  assert.equal(dj.registrarDesfecho({ repositorio: R, cardId: 'C-9', ok: false, motivo: 'Teto de tokens do dia atingido (6.000.000 de 6.000.000).' }, cfg, depois(1)), null)
  assert.equal(dj.registrarDesfecho({ repositorio: R, cardId: 'C-9', ok: false, motivo: 'Disjuntor aberto em acme/pedidos' }, cfg, depois(1)), null)
  assert.equal(falha('C-2', 2)!.aberto, false)
  // um sucesso zera a sequência
  const ok1 = dj.registrarDesfecho({ repositorio: R, cardId: 'C-3', ok: true }, cfg, depois(3))!
  assert.equal(ok1.circuito.falhasSeguidas, 0)
  assert.equal(ok1.circuito.ultimoSucessoEm, depois(3).toISOString())
  assert.equal(falha('C-4', 4)!.aberto, false)
  assert.equal(falha('C-5', 5)!.aberto, false)
  const abre = falha('C-6', 6)!
  assert.equal(abre.abriuAgora, true, 'a terceira falha seguida abre o circuito')
  assert.equal(abre.aberto, true)
  assert.ok(abre.decisaoId, 'o alarme abre um pedido de decisão')
  const pedido = d.listarPedidos({ estado: 'aberto', repositorio: R }).find((p) => p.tipo === 'disjuntor')!
  assert.equal(pedido.id, abre.decisaoId)
  assert.equal(pedido.padrao?.opcao, 'B', 'o padrão é manter pausado')
  assert.match(pedido.naoMedido, /causa/)
  assert.match(dj.bloqueioDoDisjuntor(R) ?? '', /Disjuntor aberto em acme\/pedidos.*3 execuções seguidas.*retomarDisjuntor/)
  assert.equal(dj.bloqueioDoDisjuntor('acme/outro'), null, 'o circuito é por repositório')
  // sucesso e prazo não fecham: só uma pessoa
  dj.registrarDesfecho({ repositorio: R, cardId: 'C-7', ok: true }, cfg, depois(7))
  assert.ok(dj.bloqueioDoDisjuntor(R), 'um sucesso depois de aberto não fecha o circuito')
  d.resolverVencidos(depois(10 * 24 * 60))
  assert.ok(dj.bloqueioDoDisjuntor(R), 'vencer o prazo do pedido não retoma')
  assert.equal(d.listarPedidos({ estado: 'padrao-aplicado' }).some((p) => p.id === pedido.id), true)
  assert.equal(falha('C-8', 8)!.abriuAgora, false, 'já aberto: não abre outra vez nem duplica o alarme')
  assert.equal(d.listarPedidos({ estado: 'aberto', repositorio: R }).filter((p) => p.tipo === 'disjuntor').length, 0)

  // a onda não inicia cards do repositório pausado, e não gasta sandbox
  const preparo = await prepararOnda({ pedidos: [{ titulo: 'Filtro de datas', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github', repositorio: R, branchBase: 'main', branchHead: '' }] }, {})
  assert.equal(preparo.ok, false)
  assert.match(preparo.nota, /BLOCKED.*Disjuntor aberto/)
  const ensaio = await prepararOnda({ pedidos: [{ titulo: 'Filtro de datas', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github', repositorio: R, branchBase: 'main', branchHead: '' }], ensaio: true }, {})
  assert.equal(ensaio.ok, true, 'o ensaio passa: não gasta nada')
  const outro = await prepararOnda({ pedidos: [{ titulo: 'Filtro de datas', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github', repositorio: 'acme/outro', branchBase: 'main', branchHead: '' }] }, {})
  assert.equal(outro.ok, true, 'outro repositório segue')

  // (revisão do PR) o repositório tem uma chave só: maiúsculas e endereço do navegador contam como o mesmo
  assert.equal(dj.chaveDoRepositorio('Acme/Pedidos'), 'acme/pedidos')
  assert.equal(dj.chaveDoRepositorio('https://github.com/Acme/Pedidos.git'), 'acme/pedidos')
  assert.ok(dj.bloqueioDoDisjuntor('ACME/PEDIDOS'), 'o bloqueio vale para o mesmo repositório escrito de outro jeito')
  assert.ok(dj.bloqueioDoDisjuntor('https://github.com/acme/pedidos'))
  const mix = (id: string, repo: string, min: number) => dj.registrarDesfecho({ repositorio: repo, cardId: id, ok: false, motivo: 'Falhou.' }, cfg, depois(50 * 24 * 60 + min))!
  assert.equal(mix('C-60', 'Acme/Misto', 0).aberto, false)
  assert.equal(mix('C-61', 'acme/misto', 1).aberto, false)
  const tres = mix('C-62', 'https://github.com/ACME/misto', 2)
  assert.equal(tres.aberto, true, 'três falhas escritas de três jeitos abrem o mesmo circuito')
  assert.equal(tres.repositorio, 'acme/misto')
  assert.deepEqual(Object.keys(lerEstado().disjuntor!.circuitos).filter((k) => /misto/i.test(k)), ['acme/misto'])
  assert.equal(dj.ensaiarDisjuntor('ACME/NOVO', 3, cfg, lerEstado(), T0).abriria, true)
  assert.equal(dj.retomarDisjuntor('ACME/Misto', 'Júlio', depois(51 * 24 * 60)).ok, true, 'retomar também aceita outra grafia')

  // (revisão do PR) tráfego de outros repositórios não apaga as falhas de um: o contador é do próprio circuito
  const A = 'acme/silencioso'
  const ra = (id: string, min: number) => dj.registrarDesfecho({ repositorio: A, cardId: id, ok: false, motivo: 'Falhou.' }, cfg, depois(60 * 24 * 60 + min))!
  assert.equal(ra('C-70', 0).aberto, false)
  assert.equal(ra('C-71', 1).aberto, false)
  for (let i = 0; i < 320; i++) dj.registrarDesfecho({ repositorio: `acme/ruido-${i % 7}`, cardId: `C-8${i}`, ok: i % 3 === 0, motivo: 'Falhou.' }, cfg, depois(60 * 24 * 60 + 2 + i / 100))
  const abreA = ra('C-72', 10)
  assert.equal(abreA.abriuAgora, true, 'a terceira falha seguida abre, mesmo depois de 320 desfechos de outros repositórios')
  assert.equal(abreA.circuito.falhasSeguidas, 3)
  // e a janela de uma hora é do repositório: 4 falhas dele + muito tráfego alheio + a quinta abre por hora
  const H = 'acme/hora'
  const rh = (id: string, ok: boolean, min: number) => dj.registrarDesfecho({ repositorio: H, cardId: id, ok, motivo: 'Falhou.' }, cfg, depois(70 * 24 * 60 + min))!
  rh('C-90', false, 0); rh('C-91', true, 1); rh('C-92', false, 2); rh('C-93', true, 3); rh('C-94', false, 4); rh('C-95', true, 5); rh('C-96', false, 6)
  for (let i = 0; i < 320; i++) dj.registrarDesfecho({ repositorio: `acme/outros-${i % 5}`, cardId: `C-1${i}`, ok: true }, cfg, depois(70 * 24 * 60 + 7 + i / 100))
  const quinta = rh('C-97', false, 20)
  assert.equal(quinta.abriuAgora, true)
  assert.equal(quinta.circuito.aberto?.gatilho, 'hora', 'as 5 falhas da hora continuam contadas depois de 320 desfechos alheios')

  // resumo e "vigia precisa de vigia"
  const res = dj.resumoDoDisjuntor(cfg)
  assert.match(res.resumo, /ABERTO em: .*acme\/pedidos/)
  const c = res.circuitos.find((x) => x.repositorio === R)!
  assert.equal(c.situacao, 'aberto')
  assert.equal(c.ultimoSucessoEm, depois(7).toISOString())
  assert.equal(c.ultimoDesfechoEm, depois(8).toISOString())

  // retomar: só pessoa
  assert.equal(dj.retomarDisjuntor(R, 'Chief').ok, false)
  assert.equal(dj.retomarDisjuntor(R, 'factory').ok, false)
  assert.equal(dj.retomarDisjuntor('acme/outro', 'Júlio').ok, false, 'não está aberto')
  const ret = dj.retomarDisjuntor(R, 'Júlio', depois(11 * 24 * 60))
  assert.ok(ret.ok, ret.nota)
  assert.equal(dj.bloqueioDoDisjuntor(R), null)
  assert.equal(dj.resumoDoDisjuntor(cfg).circuitos.find((x) => x.repositorio === R)!.situacao, 'fechado')
  // a sequência recomeça do zero: duas falhas não abrem
  assert.equal(falha('C-10', 11 * 24 * 60 + 1)!.aberto, false)
  assert.equal(falha('C-11', 11 * 24 * 60 + 2)!.aberto, false)

  // gatilho por hora: falhas intercaladas com sucesso, limite de 5 na última hora
  const R2 = 'acme/ruidoso'
  const g = (cardId: string, ok: boolean, min: number) => dj.registrarDesfecho({ repositorio: R2, cardId, ok, motivo: ok ? null : 'Falhou.' }, cfg, depois(20 * 24 * 60 + min))!
  g('C-20', false, 0); g('C-21', true, 5); g('C-22', false, 10); g('C-23', true, 15); g('C-24', false, 20); g('C-25', true, 25)
  assert.equal(g('C-26', false, 30).aberto, false, '4 falhas na hora ainda não abrem')
  const porHora = g('C-27', false, 35)
  assert.equal(porHora.abriuAgora, true)
  assert.equal(porHora.circuito.aberto?.gatilho, 'hora')
  assert.match(porHora.circuito.aberto?.motivo ?? '', /5 execuções pararam.*na última hora/)
  // falhas espaçadas (mais de uma hora) não abrem por hora
  const R3 = 'acme/espacado'
  for (let i = 0; i < 6; i++) { const x = dj.registrarDesfecho({ repositorio: R3, cardId: `C-3${i}`, ok: i % 2 === 1, motivo: 'Falhou.' }, cfg, depois(30 * 24 * 60 + i * 90)); assert.equal(x!.aberto, false) }

  // desligado
  const desligado = { seguidas: 0, hora: 0 }
  for (let i = 0; i < 8; i++) assert.equal(dj.registrarDesfecho({ repositorio: 'acme/livre', cardId: `C-4${i}`, ok: false, motivo: 'Falhou.' }, desligado, depois(40 * 24 * 60 + i))!.aberto, false)
  assert.match(dj.resumoDoDisjuntor(desligado).resumo, /desligado/)

  // ensaio: simula sem gravar
  const antes = JSON.stringify(lerEstado().disjuntor)
  const e1 = dj.ensaiarDisjuntor('acme/novo', 2, cfg, lerEstado(), T0)
  assert.equal(e1.abriria, false)
  const e2 = dj.ensaiarDisjuntor('acme/novo', 3, cfg, lerEstado(), T0)
  assert.equal(e2.abriria, true)
  assert.equal(e2.gatilho, 'seguidas')
  assert.match(e2.resumo, /abriria/)
  assert.equal(JSON.stringify(lerEstado().disjuntor), antes, 'o ensaio não grava nada')
  assert.match(dj.ensaiarDisjuntor('acme/novo', 3, desligado, lerEstado(), T0).resumo, /desligado/)
}



// ---------- disjuntor com retomada automática (meio-aberto) ----------
{
  const cfg = { seguidas: 3, hora: 0, autoMin: 15 }
  const R = 'acme/auto'
  const T = new Date('2026-11-27T10:00:00Z')
  const em = (min: number) => new Date(T.getTime() + min * 60_000)
  const falha = (id: string, min: number) => dj.registrarDesfecho({ repositorio: R, cardId: id, ok: false, motivo: 'Os testes falharam.' }, cfg, em(min))!
  falha('C-a1', 0); falha('C-a2', 1)
  const abre = falha('C-a3', 2)
  assert.equal(abre.abriuAgora, true)
  assert.equal(abre.circuito.aberto!.testeEm, em(17).toISOString(), 'teste 15 min depois de abrir')
  assert.equal(dj.situacaoDoCircuito(R, lerEstado(), em(10), cfg), 'aberto')
  assert.match(dj.bloqueioDoDisjuntor(R, lerEstado(), em(10), cfg)!, /execução de teste sozinho a partir de 2026-11-27 10:17 UTC/)
  assert.equal(dj.situacaoDoCircuito(R, lerEstado(), em(17), cfg), 'em-teste')
  assert.equal(dj.bloqueioDoDisjuntor(R, lerEstado(), em(17), cfg), null, 'passada a espera, deixa passar o teste')
  // o teste falha: reabre com a espera dobrada (30 min)
  const r1 = falha('C-a4', 20)
  assert.equal(r1.aberto, true)
  assert.equal(r1.abriuAgora, false, 'não abre outro alarme')
  assert.equal(r1.circuito.reaberturas, 1)
  assert.equal(r1.circuito.aberto!.testeEm, em(50).toISOString())
  // de novo: 60 min
  assert.equal(falha('C-a5', 51).circuito.aberto!.testeEm, em(111).toISOString())
  // a espera não passa de 4 h
  assert.equal(dj.esperaDaRetomadaMs(10, cfg), 240 * 60_000)
  // uma execução que terminou bem ANTES da hora do teste (começou antes de o circuito reabrir) não pula a espera
  const cedo = dj.registrarDesfecho({ repositorio: R, cardId: 'C-a5b', ok: true }, cfg, em(100))!
  assert.equal(cedo.aberto, true, 'sucesso antes de testeEm não fecha')
  assert.equal(cedo.circuito.aberto!.testeEm, em(111).toISOString())
  // o teste passa: fecha sozinho, zera as reaberturas e fecha o alarme
  const ok = dj.registrarDesfecho({ repositorio: R, cardId: 'C-a6', ok: true }, cfg, em(115))!
  assert.equal(ok.aberto, false)
  assert.equal(ok.circuito.retomadoPor, dj.QUEM_RETOMA_SOZINHO)
  assert.equal(ok.circuito.reaberturas, 0)
  assert.equal(dj.situacaoDoCircuito(R, lerEstado(), em(115), cfg), 'fechado')
  const alarme = (lerEstado().decisoes ?? []).find((p) => p.id === abre.decisaoId)!
  assert.equal(alarme.estado, 'padrao-aplicado')
  assert.equal(alarme.decididoPor, dj.QUEM_RETOMA_SOZINHO)
  // modo manual (autoMin 0): sem testeEm, nunca em teste
  const man = { seguidas: 1, hora: 0, autoMin: 0 }
  const m = dj.registrarDesfecho({ repositorio: 'acme/manual', cardId: 'C-m1', ok: false, motivo: 'x' }, man, T)!
  assert.equal(m.circuito.aberto!.testeEm, null)
  assert.equal(dj.situacaoDoCircuito('acme/manual', lerEstado(), em(10_000), man), 'aberto')
}

// ---------- pausa automática por limite do provedor do modelo ----------
{
  const ANTHROPIC = 'You have reached your specified API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.'
  const agora = new Date('2026-11-30T10:40:00Z')
  // Sem estrutura de erro de API, só frases que existem apenas em resposta de provedor de modelo.
  for (const m of [ANTHROPIC, 'Your credit balance is too low to access the Anthropic API.', 'Error: insufficient_quota', 'rate_limit_error: Number of request tokens has exceeded your per-minute rate limit', 'Failed after 3 attempts. Last error: overloaded_error']) {
    assert.ok(pz.ehLimiteDoModelo(m), m)
    assert.ok(pz.limiteDoProvedor(new Error(m)), m)
  }
  // Texto genérico num erro comum NÃO pausa: variável de billing ausente, saída de testes, rede.
  for (const m of ['A variável BILLING_MODE não está definida no sandbox.', 'Os testes falharam: expected 429, got 200', 'test_rate_limit: Too Many Requests esperado', 'Overloaded', 'A instalação falhou: npm ERR! code E404', 'git push rejected']) {
    assert.equal(pz.ehLimiteDoModelo(m), false, m)
    assert.equal(pz.limiteDoProvedor(new Error(m)), null, m)
  }
  // Erro estruturado da chamada à API (AI SDK): status de limite ou frase de limite, também dentro de cause/lastError/errors.
  const apiErro = (statusCode: number, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { name: 'AI_APICallError', statusCode, ...extra })
  assert.ok(pz.limiteDoProvedor(apiErro(429, 'Too Many Requests')))
  assert.ok(pz.limiteDoProvedor(Object.assign(new Error('Failed after 3 attempts.'), { name: 'AI_RetryError', lastError: apiErro(529, 'Overloaded') })))
  assert.ok(pz.limiteDoProvedor(new Error('Erro do agente', { cause: apiErro(402, 'Payment Required', { responseBody: '{"error":{"message":"Insufficient Balance"}}' }) })))
  assert.ok(pz.limiteDoProvedor(Object.assign(new Error('Failed'), { name: 'AI_RetryError', errors: [apiErro(500, 'x'), apiErro(400, 'Your billing hard limit was reached')] })))
  assert.equal(pz.limiteDoProvedor(apiErro(400, 'Invalid model: deepseek-v9')), null, 'erro de API que não é limite')
  assert.equal(pz.limiteDoProvedor(apiErro(500, 'Internal server error')), null)
  // Hora de retorno: Anthropic, ISO, retry-after; sem hora, espera padrão pela origem.
  assert.equal(pz.horaDeRetorno(ANTHROPIC, agora)!.toISOString(), '2026-12-01T00:00:00.000Z')
  assert.equal(pz.horaDeRetorno('quota resets at 2026-11-30T12:00:00Z', agora)!.toISOString(), '2026-11-30T12:00:00.000Z')
  assert.equal(pz.horaDeRetorno('rate limit, retry after 30 seconds', agora)!.getTime(), agora.getTime() + 30_000)
  assert.equal(pz.horaDeRetorno('Please try again in 2m', agora)!.getTime(), agora.getTime() + 120_000)
  assert.equal(pz.horaDeRetorno('Please try again in 1m30s.', agora)!.getTime(), agora.getTime() + 90_000, 'soma os componentes')
  assert.equal(pz.horaDeRetorno('try again in 1h 5m 10s', agora)!.getTime(), agora.getTime() + 3_910_000)
  assert.equal(pz.horaDeRetorno('Please try again in 450ms', agora)!.getTime(), agora.getTime() + 1000, 'no mínimo um segundo')
  assert.equal(pz.horaDeRetorno('Retry-After: 45', agora)!.getTime(), agora.getTime() + 45_000)
  assert.equal(pz.horaDeRetorno('regain access on 2026-11-01 at 00:00 UTC', agora), null, 'data no passado não vale')
  assert.equal(pz.horaDeRetorno('Overloaded', agora), null)

  // Um card para por limite: pausa gravada, card em ready, motivo reescrito, e o disjuntor não conta.
  const R = 'acme/pausa'
  const est = contextoInicial({ titulo: 'Filtro de datas com hora', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github', repositorio: R, branchBase: 'main' }).estado
  assert.equal(est.parado, false, 'o pedido do teste passa na triagem')
  const parado = pz.pararPorErro(est, ANTHROPIC, false, agora)
  assert.equal(parado.parado, true)
  assert.equal(parado.card.coluna, 'ready', 'limite do modelo devolve o card para ready')
  assert.match(parado.motivo!, /^Limite do provedor do modelo: .*2026-12-01 00:00 UTC.*Não é falha do repositório.*regain access/)
  assert.equal(dj.paradaNaoContaComoFalha(parado.motivo), true)
  assert.equal(dj.registrarDesfecho({ repositorio: R, cardId: parado.card.id, ok: false, motivo: parado.motivo }), null, 'o disjuntor ignora o limite do modelo')
  assert.equal(lerEstado().pausaDoModelo!.ate, '2026-12-01T00:00:00.000Z')
  assert.equal(lerEstado().pausaDoModelo!.origem, 'gasto')

  // Erro comum continua blocked; ensaio nunca pausa; card que a triagem já bloqueou não volta para ready.
  assert.equal(pz.pararPorErro(est, new Error('O Docker não respondeu.'), false, agora).card.coluna, 'blocked')
  assert.equal(pz.pararPorErro(est, new Error('A variável BILLING_MODE não está definida.'), false, agora).card.coluna, 'blocked')
  assert.equal(pz.pararPorErro(est, ANTHROPIC, true, agora).card.coluna, 'blocked')
  const recusado = contextoInicial({ titulo: 'Melhorar', descricao: 'Funciona bem.', criterios: 'Funciona bem', provedor: 'github', repositorio: R, branchBase: 'main' }).estado
  assert.equal(recusado.parado, true, 'a triagem recusa o pedido vago')
  assert.equal(pz.pararPorErro(recusado, ANTHROPIC, false, agora).card.coluna, recusado.card.coluna, 'card recusado pela triagem continua como estava')

  // A pausa nunca encurta: um rate limit curto depois do limite de gasto mantém a hora mais distante.
  pz.registrarLimiteDoModelo('rate_limit_error, retry after 10 seconds', agora)
  assert.equal(lerEstado().pausaDoModelo!.ate, '2026-12-01T00:00:00.000Z')

  // Enquanto vale: bloqueia a onda (antes de qualquer coisa) e aparece nas pendências; o ensaio passa.
  assert.match(pz.bloqueioDaPausa(lerEstado(), agora)!, /em pausa até 2026-12-01 00:00 UTC.*limite de gasto/)
  const pedido = { titulo: 'Filtro de datas', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github' as const, repositorio: R, branchBase: 'main', branchHead: '' }
  // prepararOnda usa o relógio real: a pausa daqui vale por uma hora a partir de agora.
  atualizarEstado((e) => ({ ...e, pausaDoModelo: { ...e.pausaDoModelo!, ate: new Date(Date.now() + 3_600_000).toISOString() } }))
  const bloqueada = await prepararOnda({ pedidos: [pedido] }, {})
  assert.equal(bloqueada.ok, false)
  assert.match(bloqueada.nota, /^BLOCKED: Limite do provedor do modelo: em pausa até/)
  assert.equal((await prepararOnda({ pedidos: [pedido], ensaio: true }, {})).ok, true, 'o ensaio não usa modelo e não pausa')

  // Termina sozinha na hora de retorno (a hora efetivamente gravada).
  const fim = new Date(Date.parse(lerEstado().pausaDoModelo!.ate) + 1000)
  assert.ok(pz.pausaAtiva(lerEstado(), new Date(fim.getTime() - 2000)))
  assert.equal(pz.pausaAtiva(lerEstado(), fim), null)
  assert.equal(pz.bloqueioDaPausa(lerEstado(), fim), null)

  // Card reservado por uma onda e parado pela pausa: o planejamento o trata como livre de novo.
  const cid = parado.card.id
  atualizarEstado((e) => ({ ...e, cards: [...e.cards.filter((c) => c.id !== cid), { ...parado.card, onda: 77 }], runs: { ...e.runs, [parado.runId]: { ...parado, card: { ...parado.card, onda: 77 } } } }))
  assert.equal(pz.cardLiberadoPelaPausa(parado.motivo), true)
  const plano = planejarOndaDeCards({ repositorio: R, limite: 5 }, lerEstado())
  assert.ok(plano.cardIds.includes(cid), `o card parado pela pausa volta ao planejamento: ${JSON.stringify(plano.pulados)}`)

  // Sem hora na mensagem: espera padrão pela origem.
  atualizarEstado((e) => ({ ...e, pausaDoModelo: null }))
  pz.registrarLimiteDoModelo('Overloaded', agora)
  assert.equal(Date.parse(lerEstado().pausaDoModelo!.ate) - agora.getTime(), pz.ESPERA_PADRAO_MS.sobrecarga)

  // Liberar antes da hora (a pedido da pessoa).
  assert.equal(pz.liberarPausaDoModelo(agora).ok, true)
  assert.equal(lerEstado().pausaDoModelo, null)
  assert.equal(pz.liberarPausaDoModelo(agora).ok, false)
}

// ---------- o estado guarda tudo e sobrevive à releitura ----------
{
  const e = lerEstado()
  assert.ok((e.decisoes ?? []).length > 5)
  assert.ok(Object.keys(e.disjuntor?.circuitos ?? {}).includes('acme/pedidos'))
  assert.equal(JSON.stringify(e).includes('ghp_'), false)
}

fs.rmSync(diretorio, { recursive: true, force: true })
console.log('check-fabrica: ok')
