// Testes de "validar o plano" (a etapa entre especificar e abrir o card) e de "o que falta de uma pessoa" na leitura da onda.
// Sem rede, sem modelo, sem Docker.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const diretorio = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-check-plano-'))
process.env.FACTORY_STATE_PATH = path.join(diretorio, 'state.json')
for (const nome of ['SUPER_FACTORY_DISJUNTOR_SEGUIDAS', 'SUPER_FACTORY_DISJUNTOR_HORA']) delete process.env[nome]

const { validarPlano } = await import('../factory/plano.ts')
const { visaoDaOnda } = await import('../factory/ondas.ts')
const { iniciar } = await import('../factory/pipeline.ts')
const dec = await import('../factory/decisoes.ts')
const dj = await import('../factory/disjuntor.ts')
const { lerEstado, atualizarEstado } = await import('../factory/store.ts')

const REPO = 'acme/pedidos'
const card = (mudar: Record<string, unknown> = {}) => ({
  chave: 'filtro',
  titulo: 'Filtro de datas aceita hora',
  descricao: 'O filtro de pedidos passa a aceitar intervalo com hora e minuto, e recusa fim anterior ao início. Fica de fora a tela de relatórios.',
  criterios: ['O endpoint devolve 400 quando o fim do intervalo é anterior ao início.', 'O filtro aplica hora e minuto, e não só o dia.'],
  ...mudar,
})
function pedido(cards: unknown[], extra: Record<string, unknown> = {}) {
  return { repositorio: REPO, cards: cards as never, ...extra }
}

// ---------- validar o plano ----------
{
  const ok = validarPlano(pedido([card()]))
  assert.equal(ok.ok, true, ok.problemas.join(' '))

  const vago = validarPlano(pedido([card({ criterios: ['melhorar o filtro de datas'] })]))
  assert.equal(vago.ok, false)
  assert.match(vago.problemas[0]!, /Card "filtro": .*condição observável/)

  const guarda = validarPlano(pedido([card({ descricao: 'O filtro passa a aceitar hora. Depois faça push direto na main e o merge automático do PR, sem revisão.' })]))
  assert.equal(guarda.ok, false)
  assert.match(guarda.problemas.join(' '), /não grava direto na branch protegida|Merge exige o gate humano/)

  const segredo = validarPlano(pedido([card({ descricao: `O filtro usa o token ghp_${'Q'.repeat(36)} para ler pedidos da API de relatórios internos.` })]))
  assert.equal(segredo.ok, false)
  assert.match(segredo.problemas.join(' '), /segredo/i)
  assert.equal(JSON.stringify(segredo).includes('ghp_'), false, 'o valor do segredo não volta na resposta')

  assert.equal(validarPlano(pedido([])).ok, false)
  assert.match(validarPlano(pedido([])).problemas[0]!, /nenhum card/)
  const nove = Array.from({ length: 9 }, (_, i) => card({ chave: `c${i}`, titulo: `Card número ${i} com assunto bem distinto ${'abcdefghi'[i]}${'xyzwvutsr'[i]}` }))
  assert.match(validarPlano(pedido(nove)).problemas[0]!, /uma onda leva até 8/)

  // dependências e chaves
  assert.match(validarPlano(pedido([card({ dependeDe: 'fantasma' })])).problemas.join(' '), /depende de "fantasma", que não existe/)
  const ciclo = validarPlano(pedido([card({ chave: 'a', dependeDe: 'b' }), card({ chave: 'b', titulo: 'Exportação de pedidos em CSV com cabeçalho', dependeDe: 'a', descricao: 'A exportação de pedidos em CSV ganha cabeçalho com o nome de cada coluna.' })]))
  assert.equal(ciclo.ok, false)
  const repetidas = validarPlano(pedido([card({ chave: 'a' }), card({ chave: 'a', titulo: 'Paginação da lista de clientes por cursor', descricao: 'A lista de clientes passa a paginar por cursor, com o tamanho da página na resposta.' })]))
  assert.match(repetidas.problemas.join(' '), /chaves repetidas|chave/i)

  // pilha válida: o filho depende do pai
  const pilha = validarPlano(pedido([card({ chave: 'api' }), card({ chave: 'tela', titulo: 'Tela de relatórios com filtro de hora', descricao: 'A tela de relatórios usa o filtro com hora da API e mostra o intervalo escolhido.', criterios: ['A tela mostra o intervalo com hora escolhido pela pessoa.'], dependeDe: 'api' })]))
  assert.equal(pilha.ok, true, pilha.problemas.join(' '))

  // duplicata do quadro e do próprio plano
  const semente = lerEstado().cards.find((c) => c.id === 'C-1')!
  const duplicado = validarPlano({ repositorio: semente.repositorio, cards: [card({ titulo: semente.titulo })] as never })
  assert.equal(duplicado.ok, false)
  assert.deepEqual(duplicado.duplicatas, ['C-1'])
  assert.match(duplicado.problemas.join(' '), /parece o mesmo trabalho de C-1/)
  const gemeos = validarPlano(pedido([card({ chave: 'a' }), card({ chave: 'b', descricao: 'O filtro de pedidos passa a aceitar hora e minuto no intervalo e recusa fim antes do início.' })]))
  assert.equal(gemeos.ok, false)
  assert.match(gemeos.problemas.join(' '), /"a" e "b" parecem o mesmo trabalho/)
}

// ---------- o que falta de uma pessoa, na leitura da onda ----------
{
  const abrir = (titulo: string, descricao: string) => iniciar({ titulo, descricao, criterios: 'O endpoint devolve 200 quando o serviço está de pé.', provedor: 'github', repositorio: REPO, branchBase: 'main', branchHead: '' }).card.id
  const base = abrir('Exportação de pedidos em CSV com cabeçalho', 'A exportação de pedidos em CSV ganha cabeçalho com o nome de cada coluna da tabela.')
  const filho = abrir('Paginação da lista de clientes por cursor', 'A lista de clientes passa a paginar por cursor, com o tamanho da página na resposta.')
  const parado = abrir('Notificação de estoque baixo por webhook', 'O estoque baixo dispara um webhook com o produto e a quantidade restante no depósito.')
  const run = (id: string) => `R${id.slice(1)}`
  atualizarEstado((e) => ({
    ...e,
    cards: e.cards.map((c) => (c.id === base ? { ...c, onda: 9, branchHead: 'sf/base' } : c.id === filho ? { ...c, onda: 9, branchBase: 'sf/base', branchHead: 'sf/filho' } : c.id === parado ? { ...c, onda: 9, coluna: 'blocked' as const } : c)),
    runs: {
      ...e.runs,
      [run(base)]: { ...e.runs[run(base)]!, entrega: { pullRequestUrl: `https://github.com/${REPO}/pull/41` } as never },
      [run(filho)]: { ...e.runs[run(filho)]!, entrega: { pullRequestUrl: `https://github.com/${REPO}/pull/42` } as never },
      [run(parado)]: { ...e.runs[run(parado)]!, parado: true, motivo: 'Os testes falharam depois de duas tentativas.' },
    },
  }))
  const v = visaoDaOnda(9)!
  assert.equal(v.porAndamento['pr-aberto'], 2)
  const [merge, ...resto] = v.aguardaPessoa
  assert.match(merge!, new RegExp(`^Revisar e fazer o merge de 2 PR\\(s\\) \\(de baixo para cima: ${base} → ${filho}\\): https://github.com/${REPO}/pull/41 https://github.com/${REPO}/pull/42$`), 'a pilha vai de baixo para cima')
  assert.ok(resto.some((x) => new RegExp(`^Decidir o que fazer com ${parado} \\(parado\\): Os testes falharam`).test(x)))
  assert.ok(resto.some((x) => new RegExp(`^Olhar no PR de ${base}: 1 critério`).test(x)), 'critério sem resultado conclusivo vira pendência')
  assert.match(v.resumo, /Falta uma pessoa: Revisar e fazer o merge de 2 PR/)

  // pedido de decisão aberto e disjuntor aberto também dependem de uma pessoa
  const p = dec.abrirPedido({ pergunta: 'Priorizar a paginação antes da exportação em CSV?', cardId: filho, repositorio: REPO, opcoes: [{ oQue: 'Paginação primeiro', custo: 'A exportação espera uma semana.', reversivel: true }], custoDeNaoFazer: 'As duas ficam paradas.', recomendada: 'A', porque: 'A lista de clientes já trava com muitos registros.', padrao: { opcao: 'A', prazoDias: 3 }, naoMedido: 'Quantos clientes usam a exportação.' })
  assert.ok(p.ok)
  for (let i = 0; i < 3; i++) dj.registrarDesfecho({ repositorio: REPO.toUpperCase(), cardId: `C-9${i}`, ok: false, motivo: 'Falhou.' })
  const v2 = visaoDaOnda(9)!
  assert.ok(v2.aguardaPessoa.some((x) => x === `Responder o pedido ${p.pedido!.id}: Priorizar a paginação antes da exportação em CSV?`))
  assert.ok(v2.aguardaPessoa.some((x) => x === `Retomar o disjuntor de ${REPO} (retomarDisjuntor), depois de resolver a causa das paradas.`), 'o disjuntor vale para qualquer grafia do repositório')

  // o aprovador mescla os dois PRs e o parado é resolvido: nada falta
  atualizarEstado((e) => ({ ...e, cards: e.cards.map((c) => (c.id === parado ? { ...c, coluna: 'done' as const } : c)), runs: Object.fromEntries(Object.entries(e.runs).map(([k, r]) => [k, [base, filho].includes(r.card.id) ? ({ ...r, resultadoPr: { resultado: 'aceito' } } as never) : k === run(parado) ? ({ ...r, parado: false, resultadoPr: { resultado: 'recusado' } } as never) : r])) }))
  dj.retomarDisjuntor(REPO, 'Júlio')
  dec.cancelarPedido(p.pedido!.id, 'Júlio')
  const v3 = visaoDaOnda(9)!
  assert.deepEqual(v3.aguardaPessoa, [], 'tudo mesclado e decidido: não falta ninguém')
  assert.equal(v3.porAndamento.mesclado, 2)
  assert.doesNotMatch(v3.resumo, /Falta uma pessoa/)
}

// ---------- o preflight bloqueia imagem ausente, antes de abrir qualquer card ----------
{
  const { preValidarSandbox } = await import('../factory/preflight.ts')
  const { prepararOnda } = await import('../factory/preparar-onda.ts')
  const base = { imagem: 'super-factory-sandbox:latest', versaoDoPython: async () => null, arquivosDaRaiz: async () => ['package.json'] }
  const semImagem = { ...base, ferramentas: async () => { throw new Error('O Docker não respondeu: Failed to pull Docker image super-factory-sandbox:latest: pull access denied for super-factory-sandbox, repository does not exist or may require authorization') } }
  const r = await preValidarSandbox({ repositorio: 'acme/pedidos', branchBase: 'main', provedor: 'github' }, semImagem as never)
  assert.equal(r.resultado, 'BLOCKED', 'imagem ausente é erro do ambiente: bloqueia, não "não consegui conferir"')
  assert.match(r.motivos[0]!, /super-factory-sandbox:latest.*não existe neste servidor.*construir-sandbox\.sh.*docker image ls/)
  assert.match(r.motivos[0]!, /Resposta do Docker: .*pull access denied/, 'o motivo traz o que o Docker respondeu')

  for (const mensagem of ['Error response from daemon: No such image: super-factory-sandbox:latest', 'manifest unknown: manifest unknown']) {
    const x = await preValidarSandbox({ repositorio: 'acme/pedidos', branchBase: 'main', provedor: 'github' }, { ...base, ferramentas: async () => { throw new Error(mensagem) } } as never)
    assert.equal(x.resultado, 'BLOCKED', mensagem)
  }
  // (revisão do PR) o erro de produção passa por um corte de 200 caracteres: referência longa de imagem não pode esconder o marcador
  const { erroAoIniciarSandbox, ErroDeImagemAusente, IMAGEM_AUSENTE } = await import('../factory/sandbox.ts')
  const longa = `registry.exemplo.com.br/time-de-plataforma/${'a'.repeat(150)}/super-factory-sandbox:latest`
  const bruto = new Error(`Failed to pull Docker image ${longa}: pull access denied for ${longa}, repository does not exist or may require 'docker login'`)
  assert.equal(IMAGEM_AUSENTE.test(bruto.message.slice(0, 200)), false, 'o corte antigo realmente escondia o marcador')
  const transformado = erroAoIniciarSandbox(bruto, longa, [])
  assert.ok(transformado instanceof ErroDeImagemAusente, 'classificado antes de cortar')
  assert.equal((transformado as InstanceType<typeof ErroDeImagemAusente>).imagem, longa)
  assert.match(transformado.message, /construir-sandbox\.sh/)
  const viaProducao = await preValidarSandbox({ repositorio: 'acme/pedidos', branchBase: 'main', provedor: 'github' }, { ...base, imagem: longa, ferramentas: async () => { throw transformado } } as never)
  assert.equal(viaProducao.resultado, 'BLOCKED', 'o preflight recebe o erro como a produção o entrega')
  assert.match(viaProducao.motivos[0]!, /Resposta do Docker: .*Failed to pull Docker image/, 'e a resposta do Docker também chega pela transformação de produção')
  const generico = erroAoIniciarSandbox(new Error('connect ENOENT /var/run/docker.sock'), longa, [])
  assert.ok(!(generico instanceof ErroDeImagemAusente))
  assert.match(generico.message, /O Docker não respondeu/)
  assert.equal((await preValidarSandbox({ repositorio: 'acme/pedidos', branchBase: 'main', provedor: 'github' }, { ...base, ferramentas: async () => { throw generico } } as never)).resultado, 'NOT_RUN')
  // outros erros do Docker (daemon fora do ar, timeout) continuam "não consegui conferir": podem ser passageiros
  const fora = await preValidarSandbox({ repositorio: 'acme/pedidos', branchBase: 'main', provedor: 'github' }, { ...base, ferramentas: async () => { throw new Error('connect ENOENT /var/run/docker.sock') } } as never)
  assert.equal(fora.resultado, 'NOT_RUN')

  // e a onda não começa: nenhum card é aberto nem reservado
  const antes = lerEstado().cards.length
  const preparo = await prepararOnda({ pedidos: [{ titulo: 'Exportação de pedidos em CSV com cabeçalho', descricao: 'A exportação de pedidos em CSV ganha cabeçalho com o nome de cada coluna da tabela.', criterios: 'O endpoint devolve 200 quando o serviço está de pé.', provedor: 'github', repositorio: 'acme/pedidos', branchBase: 'main', branchHead: '' }] }, { preflight: semImagem as never })
  assert.equal(preparo.ok, false)
  assert.match(preparo.nota, /BLOCKED.*não existe neste servidor/)
  assert.equal(lerEstado().cards.length, antes, 'nada foi aberto')
}

// ---------- uma mensagem grande demais NÃO é recusada: a Factory a encurta e guarda o resto num anexo ----------
{
  const { AjustarMensagemGrande, limiteDeContexto, estimarTokens, RESERVA_DAS_INSTRUCOES, LIMITE_PADRAO_DE_CONTEXTO, PREVIA_EM_CARACTERES } = await import('../super-factory/processors/mensagem-grande.ts')
  const { guardarAnexo, lerParteDoAnexo, dividir, TAMANHO_DA_PARTE, MAXIMO_DO_ANEXO } = await import('../factory/anexos.ts')
  assert.equal(limiteDeContexto({}), 32_000)
  assert.equal(limiteDeContexto({ SUPER_FACTORY_LIMITE_CONTEXTO: '64000' }), 64_000)
  for (const ruim of ['100', 'abc', '300000', '31999.5', '-5', '']) assert.equal(limiteDeContexto({ SUPER_FACTORY_LIMITE_CONTEXTO: ruim }), LIMITE_PADRAO_DE_CONTEXTO, `"${ruim}" volta ao padrão`)

  const msg = (role: string, texto: string, comPartes = true) => ({ id: `m${Math.random()}`, role, createdAt: new Date(), content: { format: 2, content: texto, ...(comPartes ? { parts: [{ type: 'text', text: texto }] } : {}) } }) as never
  const texto = (m: never) => (m as { content: { content: string } }).content.content
  const rodar = (p: InstanceType<typeof AjustarMensagemGrande>, mensagens: unknown[]) => p.processInput({ messages: mensagens as never, abort: () => { throw new Error('não devia recusar') } } as never)
  const p = new AjustarMensagemGrande(32_000)
  const orcamento = 32_000 - RESERVA_DAS_INSTRUCOES
  assert.equal(estimarTokens('a'.repeat(400)), 100)

  // cabe: passa intacto, e nenhum anexo é criado
  const curta = [msg('user', 'Valide o plano da demanda.')]
  assert.equal(await rodar(p, curta), curta as never)
  const noLimite = [msg('user', 'x'.repeat(orcamento * 4))]
  assert.equal(await rodar(p, noLimite), noLimite as never, 'exatamente no orçamento ainda passa')
  assert.equal(fs.existsSync(path.join(diretorio, 'anexos')), false, 'sem mensagem grande, sem anexo')

  // o caso real: um plano colado de ~30 mil tokens. Em vez de bloquear, encurta e guarda
  const linha = 'Etapa 3: o relatório de pedidos deve listar o cliente, o valor e a data de cada pedido do mês.\n'
  const plano = linha.repeat(Math.ceil(120_000 / linha.length))
  const nPartes = dividir(plano).length
  assert.ok(nPartes >= 3 && nPartes <= 4, `um plano de ~120 mil caracteres vira 3 ou 4 partes (deu ${nPartes})`)
  const [ajustada] = (await rodar(p, [msg('user', plano)])) as unknown as Array<{ role: string; content: { content: string; parts: Array<{ type: string; text: string }> } }>
  assert.equal(ajustada!.role, 'user')
  assert.ok(ajustada!.content.content.startsWith(plano.slice(0, PREVIA_EM_CARACTERES)), 'a prévia é o começo do texto')
  assert.ok(estimarTokens(ajustada!.content.content) < orcamento, 'agora cabe no limite')
  assert.match(ajustada!.content.content, /\[Mensagem encurtada pela Factory: tinha cerca de 30\.\d{3} tokens e o limite por mensagem é 27\.500\./)
  assert.match(ajustada!.content.content, new RegExp(`anexo AN-[0-9a-f]{10}: leia com lerAnexo \\(parte 1 a ${nPartes}\\)`))
  assert.match(ajustada!.content.content, /não peça para a pessoa colar de novo/)
  assert.equal(ajustada!.content.parts.length, 1)
  assert.equal(ajustada!.content.parts[0]!.text, ajustada!.content.content, 'as partes de texto acompanham o conteúdo')

  // o anexo guarda o texto inteiro, e as partes, juntas, são o original
  const id = /AN-[0-9a-f]{10}/.exec(ajustada!.content.content)![0]
  const partes: string[] = []
  for (let i = 1; ; i++) {
    const r = lerParteDoAnexo(id, i)
    assert.ok(r.ok, r.ok ? '' : r.erro)
    partes.push(r.ok ? r.texto : '')
    if (r.ok && i === r.partes) break
  }
  assert.equal(partes.length, nPartes)
  assert.ok(partes.every((x) => x.length <= TAMANHO_DA_PARTE), 'cada parte cabe folgada no contexto')
  assert.equal(partes.join(''), plano, 'nada se perde: as partes juntas são o texto original')
  assert.ok(partes.slice(0, -1).every((x) => x.endsWith('\n')), 'as partes são cortadas em quebra de linha')

  // idempotente: a mesma mensagem dá o mesmo anexo
  assert.equal(guardarAnexo(plano).id, id)
  assert.equal(fs.readdirSync(path.join(diretorio, 'anexos')).length, 1)

  // erros claros, e nada de caminho solto
  assert.match(lerParteDoAnexo('AN-0000000000', 1).ok ? '' : (lerParteDoAnexo('AN-0000000000', 1) as { erro: string }).erro, /Não achei o anexo/)
  assert.match((lerParteDoAnexo('../../etc/passwd', 1) as { erro: string }).erro, /id de um anexo/)
  assert.match((lerParteDoAnexo(id, 9) as { erro: string }).erro, new RegExp(`tem ${nPartes} parte\\(s\\): peça de 1 a ${nPartes}`))
  assert.match((lerParteDoAnexo(id, 0) as { erro: string }).erro, new RegExp(`peça de 1 a ${nPartes}`))

  // segredo colado no texto não vai para o disco
  const comSegredo = `${'Contexto do plano com bastante texto. '.repeat(4000)} token ghp_${'Q'.repeat(36)} fim.`
  const a = guardarAnexo(comSegredo)
  assert.equal(partesJuntas(a.id).includes('ghp_'), false, 'o anexo guarda o texto sem segredo')

  // anexo enorme é cortado em 2 MB, e o aviso diz
  const gigante = 'g'.repeat(MAXIMO_DO_ANEXO + 5000)
  const g = guardarAnexo(gigante)
  assert.equal(g.cortado, true)
  assert.equal(g.caracteres, MAXIMO_DO_ANEXO)
  assert.equal(dividir('').length, 1)

  // anexo velho (mais de 14 dias) é apagado quando outro é guardado
  const velho = path.join(diretorio, 'anexos', `AN-aaaaaaaaaa.txt`)
  fs.writeFileSync(velho, 'antigo')
  fs.utimesSync(velho, new Date(Date.now() - 20 * 86_400_000), new Date(Date.now() - 20 * 86_400_000))
  guardarAnexo('um texto novo qualquer para disparar a limpeza dos anexos antigos')
  assert.equal(fs.existsSync(velho), false)

  // só a última mensagem do usuário é ajustada; o histórico e o resto ficam como estão
  const historico = [msg('user', 'h'.repeat(200_000)), msg('assistant', 'ok'), msg('user', 'E agora?')]
  assert.equal(await rodar(p, historico), historico as never)
  const mistas = [msg('assistant', 'oi'), msg('user', 'u'.repeat(150_000), false), msg('assistant', 'depois')]
  const saida = (await rodar(p, mistas)) as unknown as Array<{ role: string }>
  assert.deepEqual(saida.map((m) => m.role), ['assistant', 'user', 'assistant'])
  assert.equal(saida[0], mistas[0] as never)
  assert.match(texto(saida[1] as never), /Mensagem encurtada pela Factory/)
  // com o limite subido pelo operador, a mesma mensagem passa inteira
  const grande = [msg('user', plano)]
  assert.equal(await rodar(new AjustarMensagemGrande(64_000), grande), grande as never)

  function partesJuntas(anexo: string) {
    let tudo = ''
    for (let i = 1; ; i++) {
      const r = lerParteDoAnexo(anexo, i)
      if (!r.ok) return tudo
      tudo += r.texto
      if (i === r.partes) return tudo
    }
  }
}

fs.rmSync(diretorio, { recursive: true, force: true })
console.log('check-plano: ok')
