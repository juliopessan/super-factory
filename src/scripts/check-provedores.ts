// Testes do botão "+" de provedores de modelo e do modelo por papel no painel de chaves.
// Arquivo à parte do check.ts (limite de análise do TypeScript). Sem rede: o fetch é sempre falso.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const diretorio = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-check-provedores-'))
process.env.SUPER_FACTORY_KEYS_PATH = path.join(diretorio, 'cofre', 'chaves.enc.json')
process.env.FACTORY_STATE_PATH = path.join(diretorio, 'state.json')
delete process.env.SUPER_FACTORY_MASTER_KEY
for (const nome of ['ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'SUPER_FACTORY_BUILDER_MODEL', 'SUPER_FACTORY_MODEL', 'SUPER_FACTORY_REVIEWER_MODEL']) delete process.env[nome]

const pv = await import('../factory/provedores.ts')
const chaves = await import('../factory/chaves.ts')
const { tratarChaves, paginaConfiguracoes } = await import('../super-factory/configuracoes.ts')

// ---------- catálogo: vem do Mastra, filtrado para uma chave só e sem variável proibida ----------
{
  const cat = pv.catalogoDeProvedores()
  const ids = new Set(cat.map((p) => p.id))
  assert.ok(cat.length > 100, `o catálogo tem os provedores do Mastra (${cat.length})`)
  assert.equal(pv.provedorPorId('deepseek')?.variavel, 'DEEPSEEK_API_KEY')
  assert.equal(pv.provedorPorId('openrouter'), undefined, 'o OpenRouter tem cartão fixo, fora do +')
  assert.equal(chaves.definicao('OPENROUTER_API_KEY')?.adicionado, undefined)
  assert.equal(pv.provedorPorId('groq')?.variavel, 'GROQ_API_KEY')
  for (const fixo of ['anthropic', 'openai', 'google', 'openrouter']) assert.equal(ids.has(fixo), false, `${fixo} já tem cartão fixo`)
  assert.equal(ids.has('netlify'), false, 'provedor de duas variáveis fica fora')
  assert.equal(ids.has('cloudflare-workers-ai'), false, 'endereço que depende de outra variável fica fora')
  for (const p of cat) {
    assert.match(p.variavel, /_(API_KEY|TOKEN|PAT|KEY)$/, p.variavel)
    assert.doesNotMatch(p.variavel, /^(GITHUB_|AZURE_DEVOPS|SUPER_FACTORY|FACTORY_|MASTRA_|NODE_|NPM_|DOCKER_)/, p.variavel)
  }
  assert.deepEqual(pv.lerModelo('openrouter/anthropic/claude-sonnet-5-5'), { provedor: 'openrouter', modelo: 'anthropic/claude-sonnet-5-5' })
  assert.equal(pv.lerModelo('sem-barra'), null)
  assert.equal(pv.lerModelo('deepseek/modelo com espaço'), null)
  assert.deepEqual(pv.variaveisDoProvedor('google'), ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'])
  assert.equal(pv.temChaveDoModelo('deepseek/deepseek-v4-pro', { DEEPSEEK_API_KEY: 'x' }), true)
  assert.equal(pv.temChaveDoModelo('deepseek/deepseek-v4-pro', {}), false)
  assert.equal(pv.temChaveDoModelo('inexistente/x', { DEEPSEEK_API_KEY: 'x' }), false)
}

// ---------- lista fechada: só variáveis do catálogo ----------
{
  assert.equal(chaves.definicao('DEEPSEEK_API_KEY')?.adicionado, true)
  assert.equal(chaves.definicao('GITHUB_TOKEN')?.adicionado, undefined, 'o GitHub continua fixo')
  for (const nome of ['PATH', 'NODE_OPTIONS', 'SUPER_FACTORY_MASTER_KEY', 'MCP__eco__TOKEN']) assert.equal(chaves.definicao(nome), undefined, nome)
}

const base = 'http://factory.test'
const pedir = (corpo: unknown) =>
  new Request(`${base}/configuracoes/chaves`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, host: 'factory.test', 'x-sf-csrf': '1' }, body: JSON.stringify(corpo) })
type Estado = { itens: Array<{ nome: string; grupo: string; configurada: boolean; autonomo: boolean; adicionado: boolean; valor: string | null }>; catalogo: Array<{ variavel: string; naLista: boolean; ajuda: string }> }
const lerEstado = async () => (await (await tratarChaves(new Request(`${base}/configuracoes/chaves`))).json()) as Estado
type Resposta = { salvo?: boolean; erro?: string; teste?: { ok: boolean; estado: string; mensagem: string } }
const chamar = async (corpo: unknown, fetch?: typeof globalThis.fetch) => (await (await tratarChaves(pedir(corpo), fetch ? { fetch } : {})).json()) as Resposta

const pedidos: string[] = []
function falso(status: number): typeof fetch {
  return (async (url: string | URL | Request) => {
    pedidos.push(String(url))
    return new Response('{}', { status })
  }) as typeof fetch
}
const CHAVE = 'sk-' + 'd'.repeat(40)

// ---------- adicionar um provedor pelo "+" ----------
{
  let e = await lerEstado()
  assert.equal(e.itens.some((i) => i.nome === 'DEEPSEEK_API_KEY'), false, 'antes de adicionar, o DeepSeek só está no catálogo')
  assert.equal(e.catalogo.find((c) => c.variavel === 'DEEPSEEK_API_KEY')?.naLista, false)
  assert.match(e.catalogo.find((c) => c.variavel === 'DEEPSEEK_API_KEY')!.ajuda, /deepseek\//)
  assert.equal(e.itens.find((i) => i.nome === 'ANTHROPIC_API_KEY')?.autonomo, true, 'com o construtor padrão, a Anthropic é a exigida')

  // recusada pelo provedor: nada salvo
  let r = await chamar({ acao: 'salvar', nome: 'DEEPSEEK_API_KEY', valor: CHAVE }, falso(401))
  assert.equal(r.salvo, false)
  assert.equal(r.teste?.estado, 'invalida')
  assert.equal(process.env.DEEPSEEK_API_KEY, undefined)
  assert.equal(pedidos.at(-1), 'https://api.deepseek.com/models', 'testa no /models da API do provedor')

  // aceita: grava, vale na hora e aparece na lista
  r = await chamar({ acao: 'salvar', nome: 'DEEPSEEK_API_KEY', valor: CHAVE }, falso(200))
  assert.equal(r.salvo, true)
  assert.equal(process.env.DEEPSEEK_API_KEY, CHAVE)
  assert.equal(fs.readFileSync(chaves.caminhoDoCofre(), 'utf8').includes(CHAVE), false, 'em disco só criptografado')
  e = await lerEstado()
  const item = e.itens.find((i) => i.nome === 'DEEPSEEK_API_KEY')!
  assert.equal(item.configurada, true)
  assert.equal(item.adicionado, true)
  assert.equal(item.valor, null, 'o segredo nunca volta para a tela')
  assert.equal(JSON.stringify(e).includes(CHAVE), false)
  assert.equal(e.catalogo.find((c) => c.variavel === 'DEEPSEEK_API_KEY')?.naLista, true, 'com cartão na tela, sai da busca do +')
  // a ordem: fixos de modelo, adicionados, papéis, repositório
  const ordem = e.itens.map((i) => i.nome)
  assert.ok(ordem.indexOf('GOOGLE_API_KEY') < ordem.indexOf('DEEPSEEK_API_KEY') && ordem.indexOf('DEEPSEEK_API_KEY') < ordem.indexOf('SUPER_FACTORY_BUILDER_MODEL'))

  // OpenRouter: o teste é o endpoint da chave (a lista de modelos dele é pública)
  await chamar({ acao: 'testar', nome: 'OPENROUTER_API_KEY', valor: CHAVE }, falso(200))
  assert.equal(pedidos.at(-1), 'https://openrouter.ai/api/v1/key')

  // provedor sem /models: não confirma, mas permite salvar sem teste
  r = await chamar({ acao: 'salvar', nome: 'GROQ_API_KEY', valor: CHAVE }, falso(404))
  assert.equal(r.salvo, false)
  assert.equal(r.teste?.estado, 'sem-resposta')
  r = await chamar({ acao: 'salvar', nome: 'GROQ_API_KEY', valor: CHAVE, semTeste: true }, falso(404))
  assert.equal(r.salvo, true)
  // provedor sem endereço de API no catálogo: salva sem teste
  r = await chamar({ acao: 'testar', nome: 'XAI_API_KEY', valor: CHAVE })
  assert.equal(r.teste?.estado, 'sem-resposta')

  // remover: sai do ambiente e da lista
  r = await chamar({ acao: 'remover', nome: 'GROQ_API_KEY' })
  assert.equal(process.env.GROQ_API_KEY, undefined)
  assert.equal((await lerEstado()).itens.some((i) => i.nome === 'GROQ_API_KEY'), false)
  // nome fora do catálogo continua recusado
  assert.equal((await tratarChaves(pedir({ acao: 'salvar', nome: 'NODE_OPTIONS', valor: CHAVE }))).status, 400)
}

// ---------- modelo por papel ----------
{
  // sem a chave do provedor: não salva e diz qual chave falta
  let r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_BUILDER_MODEL', valor: 'groq/llama-3.1-8b-instant' })
  assert.equal(r.salvo, false)
  assert.equal(r.teste?.estado, 'incompleta')
  assert.match(r.teste!.mensagem, /GROQ_API_KEY/)
  // formato e provedor
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_BUILDER_MODEL', valor: 'deepseek' })
  assert.match(r.erro ?? '', /provedor\/modelo/)
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_BUILDER_MODEL', valor: 'nao-existe/modelo' })
  assert.match(r.erro ?? '', /não existe no catálogo/)
  // com a chave e o modelo do catálogo: salva e vale na hora
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_BUILDER_MODEL', valor: 'deepseek/deepseek-v4-pro' })
  assert.equal(r.salvo, true, r.teste?.mensagem ?? "")
  assert.equal(process.env.SUPER_FACTORY_BUILDER_MODEL, 'deepseek/deepseek-v4-pro')
  assert.equal(chaves.provedorDoConstrutor(), 'deepseek')
  // a chave exigida no modo autônomo passa a ser a do DeepSeek
  const e = await lerEstado()
  assert.equal(e.itens.find((i) => i.nome === 'DEEPSEEK_API_KEY')?.autonomo, true)
  assert.equal(e.itens.find((i) => i.nome === 'ANTHROPIC_API_KEY')?.autonomo, false)
  assert.equal(e.itens.find((i) => i.nome === 'SUPER_FACTORY_BUILDER_MODEL')?.valor, 'deepseek/deepseek-v4-pro', 'modelo não é segredo: aparece')
  // modelo fora do catálogo (lançamento novo): pede confirmação e salva sem teste
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_MODEL', valor: 'deepseek/deepseek-v9-futuro' })
  assert.equal(r.salvo, false)
  assert.equal(r.teste?.estado, 'sem-resposta')
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_MODEL', valor: 'deepseek/deepseek-v9-futuro', semTeste: true })
  assert.equal(r.salvo, true)
  // revisor aceita "mesmo"
  r = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_REVIEWER_MODEL', valor: 'Mesmo' })
  assert.equal(r.salvo, true)
  assert.equal(process.env.SUPER_FACTORY_REVIEWER_MODEL, 'mesmo')
  // voltar ao padrão
  await chamar({ acao: 'remover', nome: 'SUPER_FACTORY_BUILDER_MODEL' })
  assert.equal(process.env.SUPER_FACTORY_BUILDER_MODEL, undefined)
  assert.equal(chaves.provedorDoConstrutor(), 'anthropic')
}

// ---------- provedor do construtor sem chave: cartão "faltando" e fora da busca do + ----------
{
  await chamar({ acao: 'remover', nome: 'DEEPSEEK_API_KEY' })
  process.env.SUPER_FACTORY_BUILDER_MODEL = 'deepseek/deepseek-v4-pro'
  const e = await lerEstado()
  const cartao = e.itens.find((i) => i.nome === 'DEEPSEEK_API_KEY')
  assert.equal(cartao?.configurada, false)
  assert.equal(cartao?.autonomo, true, 'aparece como faltando')
  assert.equal(e.catalogo.find((c) => c.variavel === 'DEEPSEEK_API_KEY')?.naLista, true, 'não aparece de novo no +')
  delete process.env.SUPER_FACTORY_BUILDER_MODEL
}

// ---------- Google: o apelido GOOGLE_GENERATIVE_AI_API_KEY conta como configurado ----------
{
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = 'AIza' + 'g'.repeat(35)
  process.env.SUPER_FACTORY_BUILDER_MODEL = 'google/gemini-2.5-flash'
  const google = (await lerEstado()).itens.find((i) => i.nome === 'GOOGLE_API_KEY')
  assert.equal(google?.configurada, true)
  assert.equal(google?.autonomo, true, 'é a chave do construtor, e está configurada (não "faltando")')
  assert.equal(JSON.stringify(await lerEstado()).includes('gggggggg'), false)
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  delete process.env.SUPER_FACTORY_BUILDER_MODEL
}

// ---------- OpenRouter: cartão fixo, sugestões de modelo e modelo padrão do chat ----------
{
  let e = await lerEstado()
  assert.equal(e.itens.some((i) => i.nome === 'OPENROUTER_API_KEY' && !i.adicionado), true, 'cartão fixo, sem precisar do +')
  assert.equal(((e as unknown as { modelos: string[] }).modelos ?? []).some((m) => m.startsWith('openrouter/')), false, 'sem chave, não sugere modelos dele')
  const r = await chamar({ acao: 'salvar', nome: 'OPENROUTER_API_KEY', valor: CHAVE }, falso(200))
  assert.equal(r.salvo, true)
  assert.equal(pedidos.at(-1), 'https://openrouter.ai/api/v1/key')
  e = await lerEstado()
  const modelos = (e as unknown as { modelos: string[] }).modelos
  assert.ok(modelos.includes('openrouter/anthropic/claude-sonnet-5.5'), 'com a chave, os modelos do OpenRouter viram sugestão nos papéis')
  assert.ok(modelos.length > 300)
  const html = await paginaConfiguracoes({ embed: false, tema: null }).text()
  assert.match(html, /setAttribute\('list', 'sf-modelos'\)/)
  // só a chave do OpenRouter (e nenhum modelo escolhido): o chat usa um modelo dele, e não o modelo local da Factory
  await chamar({ acao: 'remover', nome: 'SUPER_FACTORY_MODEL' })
  const { modeloConfigurado, origemDoModelo } = await import('../super-factory/model.ts')
  assert.equal(origemDoModelo(), 'openrouter/anthropic/claude-sonnet-5.5')
  assert.equal(modeloConfigurado(), 'openrouter/anthropic/claude-sonnet-5.5')
  // papel do construtor com um modelo do OpenRouter
  const papel = await chamar({ acao: 'salvar', nome: 'SUPER_FACTORY_BUILDER_MODEL', valor: 'openrouter/anthropic/claude-sonnet-5.5' })
  assert.equal(papel.salvo, true, papel.teste?.mensagem ?? papel.erro ?? '')
  assert.equal(chaves.provedorDoConstrutor(), 'openrouter')
  await chamar({ acao: 'remover', nome: 'SUPER_FACTORY_BUILDER_MODEL' })
  await chamar({ acao: 'remover', nome: 'OPENROUTER_API_KEY' })
  assert.equal(process.env.OPENROUTER_API_KEY, undefined)
}

// ---------- o construtor lê o modelo a cada chamada ----------
{
  const { modeloDoConstrutor } = await import('../super-factory/agents/construtor.ts')
  assert.equal(modeloDoConstrutor(), 'anthropic/claude-sonnet-5-5')
  process.env.SUPER_FACTORY_BUILDER_MODEL = 'openrouter/qwen/qwen3-coder'
  assert.equal(modeloDoConstrutor(), 'openrouter/qwen/qwen3-coder', 'troca sem reiniciar')
  delete process.env.SUPER_FACTORY_BUILDER_MODEL
}

// ---------- a tela tem o botão "+" e a seção de papéis ----------
{
  const html = await paginaConfiguracoes({ embed: false, tema: null }).text()
  assert.match(html, /\+ Adicionar provedor/)
  assert.match(html, /Qual modelo cada papel usa/)
  assert.match(html, /rel = 'noopener noreferrer'/)
  assert.match(html, /linhaDaLista.setAttribute\('role', 'listitem'\)/, 'o item de lista envolve o botão, que mantém o papel de botão')
  assert.doesNotMatch(html, /b.setAttribute\('role', 'listitem'\)/)
}

fs.rmSync(diretorio, { recursive: true, force: true })
console.log('check-provedores: ok')
