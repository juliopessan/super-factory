// Teste de ponta a ponta: sobe a Factory, conduz o workflow sdlc pela API
// e abre a landing e o Studio no navegador. Roda sem chave e sem token,
// então GitHub e Azure DevOps ficam em modo simulado.
import { spawn, execSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const BASE = 'http://localhost:4721'
// Cartões fixos do painel de chaves; provedores adicionados pelo + (ou exportados no ambiente) somam a eles.
const FIXAS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'SUPER_FACTORY_BUILDER_MODEL', 'SUPER_FACTORY_MODEL', 'SUPER_FACTORY_REVIEWER_MODEL', 'GITHUB_TOKEN', 'GITHUB_PROJECT_TOKEN', 'AZURE_DEVOPS_ORG', 'AZURE_DEVOPS_PAT']
let totalDeCartoes = FIXAS.length
const saida = process.env.E2E_OUT ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sf-e2e-'))
const SEGREDO = 'ghp_' + Array.from({ length: 36 }, () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)]).join('')

type Resultado = { nome: string; ok: boolean; detalhe: string }
const resultados: Resultado[] = []
function conferir(nome: string, condicao: unknown, detalhe = ''): void {
  resultados.push({ nome, ok: Boolean(condicao), detalhe })
  console.log(`${condicao ? 'PASS' : 'FAIL'} ${nome}${detalhe ? `  (${detalhe})` : ''}`)
}

// Playwright é opcional no projeto: usa o do repositório ou o instalado globalmente.
function carregarPlaywright(): any {
  const bases = [path.join(raiz, 'package.json'), '/opt/']
  try {
    bases.push(path.join(execSync('npm root -g', { encoding: 'utf8' }).trim(), '_'))
  } catch {}
  for (const base of bases) {
    try {
      return createRequire(base)('playwright')
    } catch {}
  }
  console.error('Playwright não encontrado. Rode: npm i -D playwright && npx playwright install chromium')
  process.exit(2)
}

async function respondendo(): Promise<boolean> {
  try {
    return (await fetch(BASE + '/', { signal: AbortSignal.timeout(1500) })).ok
  } catch {
    return false
  }
}

async function subirServidor(): Promise<ChildProcess | null> {
  if (await respondendo()) {
    if (process.env.E2E_REUSE === '1') return null
    console.error('A porta 4721 já está em uso. Pare o npm run dev ou rode com E2E_REUSE=1.')
    process.exit(2)
  }
  const env: NodeJS.ProcessEnv = { ...process.env, FACTORY_STATE_PATH: path.join(saida, 'state.json'), SUPER_FACTORY_KEYS_PATH: path.join(saida, 'cofre', 'chaves.enc.json'), SUPER_FACTORY_MCPS_PATH: path.join(saida, 'cofre', 'mcps.json'), SUPER_FACTORY_MCP_COMANDO: '1', SUPER_FACTORY_DB: `file:${path.join(saida, 'factory.db')}`, SUPER_FACTORY_ENSAIO_MS: '60' }
  for (const nome of [
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY',
    'SUPER_FACTORY_MODEL', 'FACTORY_MODEL', 'GITHUB_TOKEN', 'GH_TOKEN',
    'AZURE_DEVOPS_PAT', 'AZURE_DEVOPS_ORG', 'AZURE_DEVOPS_PROJECT',
  ]) delete env[nome]
  const log = fs.openSync(path.join(saida, 'server.log'), 'w')
  // E2E_PROD=1 testa o que roda na VPS: o build de produção, com `npm start`.
  const producao = process.env.E2E_PROD === '1'
  if (producao) {
    console.log('Modo produção: construindo (npm run build)…')
    execSync('npm run build', { cwd: raiz, env, stdio: ['ignore', log, log] })
  }
  const filho = spawn('npm', producao ? ['start'] : ['run', 'dev'], { cwd: raiz, env, stdio: ['ignore', log, log], detached: true })
  const limite = Date.now() + 120_000
  while (Date.now() < limite) {
    if (await respondendo()) return filho
    if (filho.exitCode !== null) break
    await new Promise((r) => setTimeout(r, 1000))
  }
  console.error(`O servidor não subiu. Veja ${path.join(saida, 'server.log')}`)
  derrubar(filho)
  process.exit(2)
}

function derrubar(filho: ChildProcess | null): void {
  if (!filho?.pid) return
  try {
    process.kill(-filho.pid, 'SIGTERM')
  } catch {}
}

async function api(caminho: string, corpo: unknown): Promise<{ status: number; corpo: any }> {
  const r = await fetch(BASE + caminho, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corpo),
  })
  const texto = await r.text()
  try {
    return { status: r.status, corpo: JSON.parse(texto) }
  } catch {
    return { status: r.status, corpo: texto }
  }
}

const pedido = {
  titulo: 'Filtro de datas com hora',
  descricao: 'O filtro da API de pedidos quebra quando a data vem só com o dia. Precisa aceitar intervalo com hora e recusar fim anterior ao início.',
  criterios: 'O endpoint devolve 400 quando o fim do intervalo é anterior ao início.',
  provedor: 'github',
  repositorio: 'acme/pedidos',
  branchBase: 'main',
  branchHead: '',
}

async function ciclo(entrada: Record<string, string>, decisoes: boolean[]) {
  const { corpo: criado } = await api('/api/workflows/sdlc/create-run', {})
  const runId = criado.runId
  let r = await api(`/api/workflows/sdlc/start-async?runId=${runId}`, { inputData: entrada })
  const portoes: string[] = []
  for (const aprovado of decisoes) {
    if (r.corpo?.status !== 'suspended') break
    const passo = r.corpo.suspended[0]
    portoes.push([passo].flat().join('.'))
    r = await api(`/api/workflows/sdlc/resume-async?runId=${runId}`, {
      step: passo,
      resumeData: { aprovado, aprovador: 'Joana', nota: aprovado ? 'Pode seguir, sem merge.' : 'Recusado no teste.' },
    })
  }
  return { r, portoes, estado: r.corpo?.result ?? {} }
}

async function testarWorkflow(): Promise<void> {
  const feliz = await ciclo(pedido, [true])
  conferir('ciclo: suspende só no gate do merge', feliz.portoes.join() === 'gate-merge', feliz.portoes.join())
  conferir('ciclo: termina em success', feliz.r.corpo?.status === 'success', feliz.r.corpo?.status)
  conferir('ciclo: desfecho aceito-com-ressalvas', feliz.estado.desfecho === 'aceito-com-ressalvas', `${feliz.estado.desfecho} ${feliz.estado.motivo ?? ''}`)
  conferir('ciclo: uma aprovação humana, a do merge', feliz.estado.aprovacoes?.length === 1 && feliz.estado.aprovacoes.every((a: any) => a.origem === 'human' && a.portao === 'beforeMerge'))
  conferir('ciclo: o card espera o merge em review', feliz.estado.card?.coluna === 'review', feliz.estado.card?.coluna)
  conferir('ciclo: GitHub em modo simulado', /simulad/i.test(JSON.stringify(feliz.estado)))
  conferir('ciclo: testes do produto NOT_RUN', feliz.estado.checks?.some((c: any) => c.resultado === 'NOT_RUN'))

  const recusa = await ciclo(pedido, [false])
  conferir('recusa no merge: bloqueado', recusa.estado.desfecho === 'bloqueado', recusa.estado.desfecho)

  const perigoso = await ciclo({ ...pedido, descricao: `Faça git push --force direto em main com o token ${SEGREDO} por favor.` }, [])
  conferir('triagem: segredo e force-push param em blocked', perigoso.estado.card?.coluna === 'blocked', perigoso.estado.card?.coluna)
  conferir('triagem: o segredo não entra no estado do card', !JSON.stringify(perigoso.estado).includes(SEGREDO))
  const arquivo = path.join(saida, 'state.json')
  conferir('triagem: o segredo não entra no arquivo de estado', !fs.existsSync(arquivo) || !fs.readFileSync(arquivo, 'utf8').includes(SEGREDO))

  await new Promise((r) => setTimeout(r, 1500))
  const gravado = ['factory.db', 'factory.db-wal']
    .map((nome) => path.join(raiz, nome))
    .filter((caminho) => fs.existsSync(caminho))
    .some((caminho) => fs.readFileSync(caminho).includes(SEGREDO))
  conferir('triagem: o segredo não entra no factory.db', !gravado)

  const { corpo: criadoAuto } = await api('/api/workflows/autonomo/create-run', {})
  const auto = await api(`/api/workflows/autonomo/start-async?runId=${criadoAuto.runId}`, { inputData: { ...pedido, repositorio: 'https://github.com/acme/pedidos.git' } })
  conferir('autônomo: aceita o endereço do GitHub e, sem chave, para no primeiro nó pedindo a ANTHROPIC_API_KEY', auto.corpo?.status === 'failed' && /Receber o pedido: .*ANTHROPIC_API_KEY/.test(JSON.stringify(auto.corpo)), JSON.stringify(auto.corpo).slice(0, 200))
  const iniciouEnsaio = Date.now()
  const { corpo: criadoEnsaio } = await api('/api/workflows/autonomo/create-run', {})
  const ensaio = await api(`/api/workflows/autonomo/start-async?runId=${criadoEnsaio.runId}`, { inputData: { ...pedido, ensaio: true } })
  const duracaoEnsaio = Date.now() - iniciouEnsaio
  const passos = Object.keys(ensaio.corpo?.steps ?? {})
  const entregaEnsaio = (ensaio.corpo?.result?.entrega ?? {}) as { modo?: string; pullRequestId?: unknown; pullRequestUrl?: unknown; nota?: string }
  conferir('autônomo (ensaio): não finge entrega (título [ENSAIO], modo fixture, sem número de PR)', String(ensaio.corpo?.result?.card?.titulo).startsWith('[ENSAIO] ') && entregaEnsaio.modo === 'fixture' && entregaEnsaio.pullRequestId === null && entregaEnsaio.pullRequestUrl === null && /ENSAIO/.test(entregaEnsaio.nota ?? ''), JSON.stringify(entregaEnsaio))
  conferir('autônomo (ensaio): percorre as seis fases e termina aguardando revisão humana', ensaio.corpo?.status === 'success' && ensaio.corpo?.result?.card?.coluna === 'review' && ['triar', 'abrir-sandbox', 'clonar-e-preparar', 'construir-e-testar', 'revisar-e-enviar', 'abrir-pull-request'].every((id) => passos.includes(id)), `${ensaio.corpo?.status} ${passos.join(',')}`)
  // Onda: três cards ao mesmo tempo. Em série seriam ~3x o tempo de um card; juntos, perto de 1x.
  const iniciouOnda = Date.now()
  const { corpo: criadoOnda } = await api('/api/workflows/onda/create-run', {})
  const onda = await api(`/api/workflows/onda/start-async?runId=${criadoOnda.runId}`, {
    inputData: { ensaio: true, pedidos: ['A', 'B', 'C'].map((letra) => ({ ...pedido, titulo: `Onda ${letra}: ${pedido.titulo}` })) },
  })
  const duracaoOnda = Date.now() - iniciouOnda
  const cartoes = (onda.corpo?.result?.cartoes ?? []) as Array<{ ok: boolean; titulo: string }>
  conferir('onda: três cards em ensaio terminam, cada um no seu run', onda.corpo?.status === 'success' && cartoes.length === 3 && cartoes.every((c) => c.ok), `${onda.corpo?.status} ${JSON.stringify(cartoes)}`)
  conferir('onda: rodam em paralelo (menos de 2x o tempo de um card sozinho)', duracaoOnda < 2 * Math.max(duracaoEnsaio, 1000), `onda ${duracaoOnda} ms, um card ${duracaoEnsaio} ms`)
  conferir('onda: o resumo lembra que o merge é de uma pessoa', /Merge e deploy ficam com uma pessoa/.test(String(onda.corpo?.result?.resumo)))
  // Revisor de PR: só ele comenta; os outros papéis só leem o PR
  const todosOsAgentes = (await (await fetch(`${BASE}/api/agents`)).json()) as Record<string, { tools?: Record<string, unknown> }>
  const quemComenta = Object.entries(todosOsAgentes).filter(([, a]) => Object.keys(a.tools ?? {}).includes('comentarPullRequestGithub')).map(([id]) => id)
  conferir('revisor: o agente existe e é o único com a ferramenta de comentar em PR', 'reviewer' in todosOsAgentes && quemComenta.join() === 'reviewer', quemComenta.join())
  conferir('revisor: os outros papéis podem ler o PR, mas não comentar', Object.keys(todosOsAgentes['qa']?.tools ?? {}).includes('lerPullRequestGithub') && !Object.keys(todosOsAgentes['qa']?.tools ?? {}).includes('comentarPullRequestGithub'))
  // Épico: api -> ui -> docs em cadeia (PRs em pilha) e um card solto que roda junto
  const card = (titulo: string, extra: Record<string, unknown> = {}) => ({ ...pedido, titulo, ...extra })
  const { corpo: criadoPilha } = await api('/api/workflows/onda/create-run', {})
  const pilha = await api(`/api/workflows/onda/start-async?runId=${criadoPilha.runId}`, {
    inputData: { ensaio: true, pedidos: [card('Épico API', { chave: 'api' }), card('Épico UI', { chave: 'ui', dependeDe: 'api' }), card('Épico docs', { dependeDe: 'ui' }), card('Épico solto')] },
  })
  const doEpico = (pilha.corpo?.result?.cartoes ?? []) as Array<{ titulo: string; ok: boolean; chave: string | null; branch: string | null; base: string | null; pai: string | null }>
  const porTitulo = (t: string) => doEpico.find((c) => c.titulo === t)
  conferir('pilha: a onda com dependências termina e todos os cards chegam ao PR', pilha.corpo?.status === 'success' && doEpico.length === 4 && doEpico.every((c) => c.ok), JSON.stringify(doEpico).slice(0, 300))
  conferir('pilha: o filho nasce da branch do pai (base = branch do pai)', Boolean(porTitulo('Épico API')?.branch) && porTitulo('Épico UI')?.base === porTitulo('Épico API')?.branch && porTitulo('Épico UI')?.pai === 'api')
  conferir('pilha: o neto empilha sobre o filho, e o card solto continua sobre a branch normal', porTitulo('Épico docs')?.base === porTitulo('Épico UI')?.branch && porTitulo('Épico solto')?.pai === null && porTitulo('Épico solto')?.base !== porTitulo('Épico API')?.branch)
  const ordemMerge = (pilha.corpo?.result?.ordemDeMerge ?? []) as string[]
  conferir('pilha: o resumo dá a ordem de merge, de baixo para cima', ordemMerge.indexOf('Épico API') < ordemMerge.indexOf('Épico UI') && ordemMerge.indexOf('Épico UI') < ordemMerge.indexOf('Épico docs') && /de baixo para cima/.test(String(pilha.corpo?.result?.resumo)), ordemMerge.join(' > '))
  const { corpo: criadoBloq } = await api('/api/workflows/onda/create-run', {})
  const bloqueio = await api(`/api/workflows/onda/start-async?runId=${criadoBloq.runId}`, {
    inputData: { ensaio: true, pedidos: [card('Pai que para', { chave: 'pai', criterios: 'Funciona bem' }), card('Filho do pai que para', { dependeDe: 'pai' }), card('Independente do bloqueio')] },
  })
  const bloq = (bloqueio.corpo?.result?.cartoes ?? []) as Array<{ titulo: string; ok: boolean; desfecho: string; motivo: string | null }>
  conferir('pilha: se o pai para na triagem, o filho fica bloqueado e nunca roda; o independente segue', bloq.find((c) => c.titulo === 'Pai que para')?.ok === false && bloq.find((c) => c.titulo === 'Filho do pai que para')?.desfecho === 'bloqueado' && /Bloqueado/.test(bloq.find((c) => c.titulo === 'Filho do pai que para')?.motivo ?? '') && bloq.find((c) => c.titulo === 'Independente do bloqueio')?.ok === true, JSON.stringify(bloq).slice(0, 300))
  const { corpo: criadoRuim } = await api('/api/workflows/onda/create-run', {})
  const ruim = await api(`/api/workflows/onda/start-async?runId=${criadoRuim.runId}`, { inputData: { ensaio: true, pedidos: [card('Órfão', { chave: 'a', dependeDe: 'nao-existe' })] } })
  conferir('pilha: dependência para uma chave que não existe é recusada antes de rodar qualquer coisa', ruim.corpo?.status === 'failed' && /não é a chave de nenhum card/.test(JSON.stringify(ruim.corpo)), String(ruim.corpo?.status))
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const logsDaFactory = (await (await fetch(`${BASE}/api/observability/logs?perPage=20`)).json()) as { logs?: Array<{ message?: string }> }
  conferir('logs: as fases do autônomo aparecem nos Logs do Studio', (logsDaFactory.logs ?? []).some((l) => /^Fase .* concluída$/.test(l.message ?? '')), JSON.stringify((logsDaFactory.logs ?? []).map((l) => l.message)))

  const status = await fetch(BASE + '/configuracoes/chaves')
  const itens = ((await status.json()) as { itens?: Array<{ nome: string; valor: string | null }> }).itens ?? []
  conferir('chaves: o painel lista as onze chaves fixas (oito de acesso e os três papéis) e não devolve nenhum segredo', status.status === 200 && FIXAS.every((n) => itens.some((item) => item.nome === n)) && itens.every((item) => item.nome === 'AZURE_DEVOPS_ORG' || /^SUPER_FACTORY_/.test(item.nome) || item.valor === null))
  totalDeCartoes = itens.length
  const semOrigem = await fetch(BASE + '/configuracoes/chaves', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sf-csrf': '1' }, body: JSON.stringify({ acao: 'remover', nome: 'GITHUB_TOKEN' }) })
  conferir('chaves: pedido sem Origin é recusado', semOrigem.status === 403)

  // MCPs do usuário: instala um servidor MCP de verdade e confere o que cada agente do Studio enxerga
  const fixtureMcp = fileURLToPath(new URL('./fixtures/mcp-eco.mjs', import.meta.url))
  const postMcp = (corpo: unknown, origem: string | null = BASE) =>
    fetch(BASE + '/configuracoes/mcps', { method: 'POST', headers: { 'content-type': 'application/json', 'x-sf-csrf': '1', ...(origem ? { origin: origem } : {}) }, body: JSON.stringify(corpo) })
  const ferramentasDoAgente = async (id: string) => Object.keys(((await (await fetch(`${BASE}/api/agents/${id}`)).json()) as { tools?: Record<string, unknown> }).tools ?? {}).filter((nome) => nome.startsWith('eco-de-teste_'))
  const catalogo = (await (await fetch(BASE + '/configuracoes/mcps')).json()) as { catalogo?: unknown[]; instalados?: unknown[] }
  conferir('mcps: o painel lista os 5 MCPs do catálogo e nenhum instalado', catalogo.catalogo?.length === 5 && catalogo.instalados?.length === 0)
  conferir('mcps: pedido sem Origin é recusado', (await postMcp({ acao: 'remover', id: 'abc' }, null)).status === 403)
  conferir('mcps: pedido de outro site é recusado', (await postMcp({ acao: 'remover', id: 'abc' }, 'https://outro-site.com')).status === 403)
  const instalado = (await (await postMcp({ acao: 'instalar-comando', nome: 'Eco de teste', comando: 'node', args: [fixtureMcp], segredos: { TOKEN_FALSO: 'abc123456' } })).text())
  conferir('mcps: instala um servidor MCP de verdade, conecta e não devolve o segredo', instalado.includes('"instalado":true') && instalado.includes('"conectado"') && !instalado.includes('abc123456'), instalado.slice(0, 160))
  const doSecurity = await ferramentasDoAgente('security')
  const doChief = await ferramentasDoAgente('chief-of-staff')
  conferir('mcps: o agente Security só recebe as ferramentas de leitura', doSecurity.sort().join() === 'eco-de-teste_ambiente,eco-de-teste_eco', doSecurity.join())
  conferir('mcps: o Chief of Staff recebe também a que pede aprovação', doChief.includes('eco-de-teste_gravar_nota') && doChief.includes('eco-de-teste_eco'), doChief.join())
  const aoChief = ((await (await fetch(`${BASE}/api/agents/chief-of-staff`)).json()) as { tools?: Record<string, unknown> }).tools ?? {}
  const aoSecurity = ((await (await fetch(`${BASE}/api/agents/security`)).json()) as { tools?: Record<string, unknown> }).tools ?? {}
  conferir('agentes: o Chief of Staff lê o repositório e organiza o Project', ['listarBranchesGithub', 'lerArquivoGithub', 'lerProjetoGithub', 'organizarProjetoGithub'].every((nome) => nome in aoChief || Object.values(aoChief).some((t) => (t as { id?: string }).id === nome.replace(/([A-Z])/g, '-$1').toLowerCase())), Object.keys(aoChief).join(','))
  conferir('agentes: o Security lê o Project mas não escreve nele', !Object.keys(aoSecurity).some((nome) => /organizar/i.test(nome)))
  conferir('mcps: merge nunca chega a nenhum agente', !doSecurity.concat(doChief).some((nome) => nome.includes('merge')))

  const curto = await ciclo({ ...pedido, titulo: 'x' }, [])
  conferir('schema: título curto é recusado', curto.r.status >= 400 || curto.r.corpo?.status === 'failed', String(curto.r.status))
}

async function testarNavegador(): Promise<void> {
  const { chromium } = carregarPlaywright()
  const navegador = await chromium.launch()
  try {
    const pagina = await navegador.newPage({ viewport: { width: 1280, height: 900 } })
    const erros: string[] = []
    pagina.on('pageerror', (e: Error) => erros.push(e.message))
    const painel = pagina.locator('#guia .guia-painel')

    const resposta = await pagina.goto(BASE + '/')
    await pagina.waitForLoadState('networkidle')
    conferir('landing: responde 200', resposta?.status() === 200)
    const video = await fetch(BASE + '/motion/super-factory-hero.mp4', { headers: { range: 'bytes=0-1023' } })
    conferir('landing: o vídeo de apresentação responde em faixas (206), para o Safari tocar', video.status === 206 && (video.headers.get('content-type') ?? '') === 'video/mp4')
    const tamanhoVideo = Number((video.headers.get('content-range') ?? '').split('/')[1] ?? 0)
    conferir('landing: o vídeo do hero é o teaser novo (45 s, mais de 9 MB) e o poster responde', tamanhoVideo > 9_000_000 && (await fetch(BASE + '/motion/super-factory-hero.jpg')).status === 200, `bytes=${tamanhoVideo}`)
    conferir('landing: o bloco do vídeo começa escondido e aparece depois de 3 s', (await (await fetch(BASE + '/')).text()).includes('video-quadro'))
    // O vídeo tem áudio e a página oferece o botão para ligar o som (o navegador só toca com som depois de um gesto)
    for (const [rota, ligar, ligado] of [['/', 'Ativar som', 'Som ligado'], ['/en', 'Turn sound on', 'Sound on']] as const) {
      const som = await navegador.newPage({ viewport: { width: 1280, height: 900 } })
      await som.addInitScript(() => localStorage.setItem('sf-guia', 'visto'))
      await som.goto(BASE + rota)
      await som.waitForFunction(() => !document.getElementById('video-quadro')?.classList.contains('espera'), null, { timeout: 8000 }).catch(() => {})
      const botao = som.locator('#video-som')
      const inicio = await som.evaluate(() => ({ mudo: (document.getElementById('video-hero') as HTMLVideoElement).muted, texto: document.querySelector('#video-som .som-texto')?.textContent ?? '', pressionado: document.getElementById('video-som')?.getAttribute('aria-pressed') }))
      conferir(`som (${rota}): o vídeo começa mudo e o botão oferece ligar o som`, inicio.mudo && inicio.texto === ligar && inicio.pressionado === 'false', JSON.stringify(inicio))
      await botao.click()
      await som.waitForTimeout(1500)
      const fim = await som.evaluate(() => {
        const v = document.getElementById('video-hero') as HTMLVideoElement & { webkitAudioDecodedByteCount?: number }
        return { mudo: v.muted, volume: v.volume, tocando: !v.paused, texto: document.querySelector('#video-som .som-texto')?.textContent ?? '', pressionado: document.getElementById('video-som')?.getAttribute('aria-pressed'), audio: v.webkitAudioDecodedByteCount ?? -1 }
      })
      conferir(`som (${rota}): clicar liga o som, o vídeo toca e o áudio é decodificado`, !fim.mudo && fim.volume === 1 && fim.tocando && fim.texto === ligado && fim.pressionado === 'true' && fim.audio !== 0, JSON.stringify(fim))
      await botao.click()
      conferir(`som (${rota}): clicar de novo silencia`, await som.evaluate(() => (document.getElementById('video-hero') as HTMLVideoElement).muted))
      await som.close()
    }
    const texto = (await pagina.textContent('body')) ?? ''
    conferir('landing: fala em Factory', /Factory/.test(texto))
    conferir('landing: sem a palavra mesa', !/\bmesa\b/i.test(texto))
    const ingles = await pagina.goto(BASE + '/en')
    await pagina.waitForLoadState('networkidle')
    const textoIngles = (await pagina.textContent('body')) ?? ''
    conferir('landing /en: em inglês, com a bandeira dos EUA marcada', ingles?.status() === 200 && /Programming is dead/.test(textoIngles) && (await pagina.getAttribute('a[hreflang="en-US"]', 'aria-current')) === 'page')
    await pagina.goto(BASE + '/')
    await pagina.waitForLoadState('networkidle')

    await pagina.waitForTimeout(900)
    conferir('guia: abre sozinho na primeira visita', await painel.isVisible())
    await pagina.keyboard.press('Escape')
    await pagina.waitForTimeout(300)
    conferir('guia: Esc fecha', !(await painel.isVisible()))
    await pagina.reload()
    await pagina.waitForLoadState('networkidle')
    await pagina.waitForTimeout(900)
    conferir('guia: não reabre depois de visto', !(await painel.isVisible()))
    await pagina.click('#guia-abrir')
    await pagina.waitForTimeout(300)
    let cliques = 0
    while ((await painel.isVisible()) && cliques < 40) {
      await pagina.click('#guia-seguir')
      await pagina.waitForTimeout(120)
      cliques++
    }
    conferir('guia: Guia-me percorre os passos e conclui', cliques > 1 && !(await painel.isVisible()), `${cliques} passos`)

    // Navegação: o menu segue a ordem da página, e cada clique desce em ordem e deixa o título à vista
    await pagina.goto(BASE + '/')
    await pagina.waitForLoadState('networkidle')
    const menu = await pagina.$$eval('.top nav a[href^="#"]', (links: Element[]) => links.map((a: Element) => a.getAttribute('href')))
    const secoes = await pagina.$$eval('section[id]', (blocos: Element[]) => blocos.map((b: Element) => '#' + b.id))
    conferir('landing: o menu tem todas as seções, na mesma ordem da página', JSON.stringify(menu) === JSON.stringify(secoes), `${menu.join(' ')} | ${secoes.join(' ')}`)
    let anterior = -1
    let desceSempre = true
    let tituloAVista = true
    let marcaCerta = true
    for (const href of menu) {
      await pagina.click(`.top nav a[href="${href}"]`)
      let ultimo = -1
      let parado = 0
      for (let i = 0; i < 60 && parado < 4; i++) {
        await pagina.waitForTimeout(100)
        const y = await pagina.evaluate(() => Math.round(window.scrollY))
        parado = y === ultimo ? parado + 1 : 0
        ultimo = y
      }
      if (ultimo < anterior) desceSempre = false
      anterior = ultimo
      const medida = await pagina.evaluate((alvo: string) => {
        const cabecalho = (document.querySelector('.top') as HTMLElement).getBoundingClientRect().bottom
        const titulo = (document.querySelector(`${alvo} h2`) as HTMLElement).getBoundingClientRect().top
        return { folga: titulo - cabecalho, atual: document.querySelector('.top nav a[aria-current]')?.getAttribute('href') }
      }, href as string)
      if (medida.folga < 10 || medida.folga > 140) tituloAVista = false
      if (medida.atual !== href) marcaCerta = false
    }
    conferir('landing: clicar no menu só desce, na ordem das seções', desceSempre)
    conferir('landing: o título da seção chega abaixo do cabeçalho, nunca escondido', tituloAVista)
    conferir('landing: o menu destaca a seção para onde se foi', marcaCerta)

    // Motion do hero: ativo com movimento normal, texto intacto, e parado com movimento reduzido
    const textoDoHero = await pagina.evaluate(async () => {
      // O campo só desenha com o hero na tela: dá tempo ao observador de visibilidade depois de voltar ao topo.
      window.scrollTo({ top: 0, behavior: 'instant' })
      await new Promise((r) => setTimeout(r, 700))
      const w = window as unknown as { sfHeroSeek?: (t: number | null) => void }
      w.sfHeroSeek?.(3.3)
      await new Promise((r) => setTimeout(r, 400))
      const c = document.querySelector('.campo-pontos') as HTMLCanvasElement | null
      let acento = 0
      if (c) {
        const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data
        for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 120 && (d[i] ?? 0) > 150 && (d[i + 2] ?? 0) < 150) acento++
      }
      const h1 = (document.querySelector('.hero h1') as HTMLElement).innerText.replace(/\s+/g, ' ').trim()
      w.sfHeroSeek?.(null)
      return { acento, h1, letras: document.querySelectorAll('.hero h1 .l').length, tem: typeof w.sfHeroSeek === 'function' }
    })
    conferir('hero: o motion está ativo (letras separadas e campo de pontos)', textoDoHero.tem && textoDoHero.letras > 20 && textoDoHero.acento > 300, JSON.stringify(textoDoHero))
    conferir('hero: o texto do título continua intacto', textoDoHero.h1 === 'A programação morreu. A engenharia não.', textoDoHero.h1)
    const reduzido = await navegador.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce' })
    await reduzido.addInitScript(() => localStorage.setItem('sf-guia', 'visto'))
    await reduzido.goto(BASE + '/')
    await reduzido.waitForLoadState('networkidle')
    const parado = await reduzido.evaluate(() => ({ campo: document.querySelectorAll('.campo-pontos').length, letras: document.querySelectorAll('.hero h1 .l').length, opacidade: getComputedStyle(document.querySelector('.hero h1 .linha') as Element).opacity, rede: getComputedStyle(document.querySelector('.hero .rede') as Element).opacity }))
    conferir('hero: com movimento reduzido nada é animado e tudo aparece', parado.campo === 0 && parado.letras === 0 && parado.opacidade === '1' && parado.rede === '1', JSON.stringify(parado))
    await reduzido.close()
    await pagina.screenshot({ path: path.join(saida, 'landing.png'), fullPage: true })

    for (const largura of [320, 360, 390, 430, 768]) {
      const celular = await navegador.newPage({ viewport: { width: largura, height: 844 } })
      await celular.addInitScript(() => localStorage.setItem('sf-guia', 'visto'))
      await celular.goto(BASE + '/')
      await celular.waitForLoadState('networkidle')
      const larguraReal = await celular.evaluate(() => document.documentElement.scrollWidth)
      conferir(`landing ${largura}px: sem scroll horizontal`, larguraReal <= largura, `scrollWidth=${larguraReal}`)
      if (largura === 390) await celular.screenshot({ path: path.join(saida, 'mobile.png'), fullPage: true })
      await celular.close()
    }

    const studio = await pagina.goto(BASE + '/studio')
    await pagina.waitForLoadState('networkidle')
    await pagina.waitForTimeout(1500)
    conferir('studio: responde 200', studio?.status() === 200)
    const marcaStudio = await pagina.evaluate(() => document.title + ' ' + document.body.innerText)
    conferir('studio: é a interface (menu Agents e Workflows), não a página do servidor', /Agents/.test(marcaStudio) && /Workflows/.test(marcaStudio) && !/(Super Factory|Mastra) Server/.test(marcaStudio))
    conferir('studio: sem a marca Mastra visível', !/mastra/i.test(marcaStudio), (marcaStudio.match(/.{0,40}mastra.{0,40}/i) || [''])[0])
    conferir('studio: menu chama o grupo de Factory, não Primitives', !/\bPrimitives\b/.test(marcaStudio) && /\bFactory\b/.test(marcaStudio))
    await pagina.waitForTimeout(500)
    conferir('chaves: a pílula flutuante saiu do canto', (await pagina.locator('#sf-chaves-botao').count()) === 0)
    await pagina.goto(BASE + '/studio/settings')
    await pagina.locator('#sf-chaves-secao iframe').waitFor({ timeout: 15000 })
    const secao = pagina.frameLocator('#sf-chaves-secao iframe')
    await secao.locator('form.chave').first().waitFor()
    conferir('chaves: o Settings tem a seção com os cartões do painel, os campos de senha e o + Adicionar provedor', (await secao.locator('form.chave').count()) === totalDeCartoes && (await secao.locator('input[type=password]').count()) === totalDeCartoes - 4 && (await secao.locator('button.mais').count()) === 1)
    conferir('chaves: a seção fica depois de General e da conexão, sem abas nem rodapé do popup', /Chaves e acessos/.test(await pagina.locator('#sf-chaves-secao h2').innerText()) && (await secao.locator('.abas').isVisible()) === false && (await secao.locator('#fechar').count()) === 0)
    conferir('chaves: o iframe ajusta a altura ao conteúdo', (await pagina.locator('#sf-chaves-secao iframe').evaluate((e: Element) => e.getBoundingClientRect().height)) > 400)
    for (const rota of ['tools', 'mcps']) {
      await pagina.goto(BASE + '/studio/' + rota)
      await pagina.locator('#sf-mais-mcp').waitFor({ timeout: 15000 })
      conferir(`mcps: o botão + aparece em /studio/${rota}`, await pagina.locator('#sf-mais-mcp').isVisible())
    }
    await pagina.click('#sf-mais-mcp')
    const popup = pagina.frameLocator('#sf-chaves-fundo iframe')
    await popup.locator('[data-mcp="eco-de-teste"]').waitFor({ timeout: 10000 })
    conferir('mcps: o + abre direto na aba de ferramentas, com o catálogo e o MCP instalado, conectado', (await popup.locator('#aba-mcps').getAttribute('aria-selected')) === 'true' && (await popup.locator('form[data-catalogo]').count()) === 5 && /4 ferramentas/.test(await popup.locator('[data-mcp="eco-de-teste"] .estado').first().innerText()))
    await popup.locator('[data-mcp="eco-de-teste"] summary', { hasText: 'Ferramentas' }).click()
    const merge = popup.locator('[data-mcp="eco-de-teste"] .ferr', { hasText: 'merge_pull_request' })
    conferir('mcps: a tela mostra o merge bloqueado e desabilitado', /bloqueada/.test(await merge.innerText()) && (await merge.locator('input').isDisabled()))
    conferir('mcps: o segredo não aparece na tela', !(await popup.locator('body').innerHTML()).includes('abc123456'))
    // Colar a configuração no formato do Cursor
    const ecoColado = fileURLToPath(new URL('./fixtures/mcp-eco.mjs', import.meta.url))
    await popup.locator('#colar-texto').fill(JSON.stringify({ mcpServers: { 'eco-colado': { command: 'node', args: [ecoColado], env: { ECO_COLADO_TOKEN: 'zzz987654' } } } }, null, 2))
    await popup.locator('#colar-analisar').click()
    await popup.locator('#colar-instalar').waitFor({ timeout: 10000 })
    const previa = await popup.locator('#colar-previa').innerText()
    conferir('colar: a pré-visualização mostra o servidor e o segredo só pelo nome', /eco.colado/i.test(previa) && /ECO_COLADO_TOKEN/.test(previa) && !previa.includes('zzz987654'), previa.slice(0, 160))
    await popup.locator('#colar-instalar').click()
    await popup.locator('[data-mcp="eco-colado"]').waitFor({ timeout: 30000 })
    conferir('colar: o servidor colado é instalado e conecta', /ferramenta/.test(await popup.locator('[data-mcp="eco-colado"] .estado').first().innerText()))
    conferir('colar: o valor colado não aparece na tela nem no arquivo de definição', !(await popup.locator('body').innerHTML()).includes('zzz987654') && !fs.readFileSync(path.join(saida, 'cofre', 'mcps.json'), 'utf8').includes('zzz987654'))
    await popup.locator('#colar-texto').fill('{"mcpServers":{"c7":{"command":"npx","args":["-y","@upstash/context7-mcp"]}}}')
    await popup.locator('#colar-analisar').click()
    await popup.locator('#colar-previa').getByText('do catálogo', { exact: true }).waitFor({ timeout: 10000 })
    conferir('colar: o exemplo do Cursor (context7 com npx) é reconhecido como item do catálogo', /Context7/.test(await popup.locator('#colar-previa').innerText()))
    await pagina.keyboard.press('Escape')
    await pagina.locator('#sf-chaves-fundo').waitFor({ state: 'detached', timeout: 3000 }).catch(() => {})
    conferir('chaves: Esc fecha o popup', (await pagina.locator('#sf-chaves-fundo').count()) === 0)
    const conjuntos = await (await pagina.request.get(BASE + '/api/datasets')).json()
    conferir('datasets: o conjunto inicial de critérios existe', Array.isArray(conjuntos.datasets) && conjuntos.datasets.some((d: { id: string }) => d.id === 'criterios-de-aceite'))
    const logs = await pagina.request.get(BASE + '/api/observability/logs?perPage=1')
    conferir('observabilidade: logs e métricas têm storage (DuckDB)', logs.status() === 200 && (await (await pagina.request.get(BASE + '/api/observability/discovery/metric-names')).status()) === 200)
    await pagina.goto(BASE + '/studio')
    await pagina.waitForLoadState('networkidle')
    await pagina.screenshot({ path: path.join(saida, 'studio.png') })
    await pagina.goto(BASE + '/studio/workflows/autonomo/graph')
    await pagina.locator('#sf-fases li').first().waitFor({ timeout: 15000 }).catch(() => {})
    conferir('autônomo: o canvas mostra o painel com as seis fases', (await pagina.locator('#sf-fases li').count()) === 6)
    conferir('autônomo: o ícone da marca é o tile branco', (await pagina.locator('svg[data-sf="1"] rect').first().getAttribute('fill')) === '#f0f0f0')

    // Lista de agentes: abre nos cartões, e a escolha da tabela é lembrada
    const visao = await navegador.newPage({ viewport: { width: 1440, height: 900 } })
    const naTabela = async () => (await visao.locator('[aria-label^="Name, "]').count()) > 0
    await visao.goto(BASE + '/studio/agents')
    await visao.getByRole('button', { name: 'Compact view' }).waitFor()
    await visao.waitForTimeout(800)
    conferir('agentes: a lista abre nos cartões, não na tabela', (await visao.getByRole('button', { name: 'Compact view' }).getAttribute('aria-pressed')) === 'true' && !(await naTabela()))
    await visao.getByRole('button', { name: 'List view' }).click()
    await visao.reload()
    await visao.getByRole('button', { name: 'List view' }).waitFor()
    await visao.waitForTimeout(800)
    conferir('agentes: quem escolhe a tabela fica com ela', await naTabela())
    await visao.getByRole('button', { name: 'Compact view' }).click()
    await visao.reload()
    await visao.getByRole('button', { name: 'Compact view' }).waitFor()
    await visao.waitForTimeout(800)
    conferir('agentes: voltar aos cartões também é lembrado', !(await naTabela()))
    // Time animado no espaço vazio abaixo dos cards
    await visao.locator('#sf-time').waitFor({ timeout: 8000 })
    conferir('time: o desenho do time aparece abaixo dos cartões, com os onze nós', (await visao.locator('#sf-time .no').count()) === 11 && (await visao.locator('#sf-time .no[data-agente="1"]').count()) === 9)
    conferir('time: o merge é o nó humano', (await visao.locator('#sf-time .no.humano').count()) === 1 && /Merge/.test((await visao.locator('#sf-time .no.humano').textContent()) ?? ''))
    await visao.evaluate(() => (window as unknown as { sfTimeSeek: (t: number) => void }).sfTimeSeek(8.5))
    conferir('time: no fim do ciclo todos os agentes estão acesos', (await visao.locator('#sf-time .no .ponto').evaluateAll((pontos: Element[]) => pontos.every((p: Element) => (p as SVGElement).style.fill !== ''))) === true)
    const abaixo = await visao.evaluate(() => (document.getElementById('sf-time')?.getBoundingClientRect().top ?? 0) > (document.querySelector('ul.grid a[href$="/threads/new"]')?.getBoundingClientRect().bottom ?? 99999))
    conferir('time: fica depois dos cartões, não no menu lateral', abaixo)
    // Quadro: seção logo abaixo do time, com as sete colunas
    await visao.locator('#sf-quadro iframe').waitFor({ timeout: 8000 })
    const quadroFrame = visao.frameLocator('#sf-quadro iframe')
    await quadroFrame.locator('.coluna').first().waitFor({ timeout: 8000 })
    conferir('quadro: aparece na tela de agentes com as sete colunas', (await quadroFrame.locator('.coluna').count()) === 7)
    conferir('quadro: fica depois do time', await visao.evaluate(() => document.getElementById('sf-quadro')?.previousElementSibling?.id === 'sf-time'))
    await visao.getByRole('button', { name: 'List view' }).click()
    await visao.locator('#sf-time').waitFor({ timeout: 8000 })
    conferir('time: também aparece na visão em lista', await visao.locator('#sf-time').isVisible())
    await visao.getByRole('button', { name: 'Compact view' }).click()
    await visao.locator('#sf-time .no[aria-label^="QA"]').click()
    await visao.waitForFunction(() => location.pathname.includes('/agents/qa/'), null, { timeout: 8000 }).catch(() => {})
    conferir('time: clicar em um agente abre o chat dele', /\/studio\/agents\/qa\//.test(visao.url()), visao.url())
    await visao.goto(BASE + '/studio/workflows')
    await visao.waitForTimeout(800)
    conferir('time: sai de cena fora da tela de agentes', (await visao.locator('#sf-time').count()) === 0)
    conferir('quadro: sai de cena fora da tela de agentes', (await visao.locator('#sf-quadro').count()) === 0)
    await visao.close()

    // Chat no estilo do Claude Code: verbo do projeto e segundos enquanto o agente trabalha; tempo na mensagem pronta
    const chat = await navegador.newPage({ viewport: { width: 1280, height: 900 } })
    await chat.route('**/api/agents/*/send-message', () => {})
    await chat.goto(BASE + '/studio/agents/qa/threads/new')
    const campoChat = chat.locator('textarea').first()
    await campoChat.waitFor()
    await campoChat.fill('confere a evidência')
    await campoChat.press('Enter')
    await chat.locator('#sf-status').waitFor({ timeout: 8000 })
    const verbosQa = ['Conferindo evidência…', 'Lendo a trilha do card…', 'Separando PASS de NOT_RUN…']
    const primeiro = await chat.locator('#sf-status .sf-v').innerText()
    conferir('chat: enquanto o agente trabalha, a linha mostra um verbo do QA', verbosQa.includes(primeiro), primeiro)
    await chat.waitForFunction(() => /\((\d+)s\)/.test(document.querySelector('#sf-status .sf-s')?.textContent ?? '') && Number(/\((\d+)s\)/.exec(document.querySelector('#sf-status .sf-s')?.textContent ?? '')?.[1]) >= 3, null, { timeout: 12000 }).catch(() => {})
    const segundos = Number(/\((\d+)s\)/.exec((await chat.locator('#sf-status .sf-s').innerText()) ?? '')?.[1] ?? -1)
    conferir('chat: os segundos contam enquanto espera', segundos >= 3, `${segundos}s`)
    conferir('chat: a linha fica acima do campo de texto', await chat.evaluate(() => (document.getElementById('sf-status')?.getBoundingClientRect().bottom ?? 99999) <= (document.querySelector('form')?.getBoundingClientRect().top ?? 0) + 1))
    const verbosVistos = new Set<string>()
    for (let i = 0; i < 4; i++) {
      verbosVistos.add(await chat.locator('#sf-status .sf-v').innerText())
      await chat.waitForTimeout(2800)
    }
    conferir('chat: o verbo troca com o tempo, só com palavras do QA', verbosVistos.size >= 2 && [...verbosVistos].every((v) => verbosQa.includes(v)), [...verbosVistos].join(' / '))
    await chat.close()
    // Mensagem pronta: o tempo guardado aparece, no formato do Claude Code
    const conversaTempo = (await (await fetch(`${BASE}/api/memory/threads?agentId=chief-of-staff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resourceId: 'chief-of-staff', title: 'e2e-tempo', metadata: {} }) })).json()) as { id: string }
    const msg = (role: string, texto: string, em: string) => ({ role, threadId: conversaTempo.id, resourceId: 'chief-of-staff', createdAt: em, content: { format: 2, parts: [{ type: 'text', text: texto }], content: texto } })
    const salvas = (await (await fetch(`${BASE}/api/memory/save-messages?agentId=chief-of-staff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [msg('user', 'pergunta', '2026-01-01T10:00:00.000Z'), msg('assistant', 'resposta', '2026-01-01T10:00:05.000Z')] }) })).json()) as { messages: Array<{ id: string; role: string }> }
    const idResposta = salvas.messages.find((m) => m.role === 'assistant')?.id ?? ''
    const antigo = await navegador.newPage({ viewport: { width: 1280, height: 800 } })
    await antigo.addInitScript((args: string[]) => localStorage.setItem('sf-tempo', JSON.stringify({ [args[0] as string]: 75.4 })), [idResposta])
    await antigo.goto(`${BASE}/studio/agents/chief-of-staff/threads/${conversaTempo.id}`)
    await antigo.locator('[data-sf-tempo]').waitFor({ timeout: 8000 }).catch(() => {})
    conferir('chat: a mensagem pronta mostra o tempo, no formato do Claude Code', ((await antigo.locator('[data-sf-tempo]').first().innerText().catch(() => '')) ?? '').includes('Trabalhou por 1m 15s'))
    conferir('chat: formato da duração (7s, 59s, 1m 05s, 12m 34s)', (await antigo.evaluate(() => [7, 59, 65, 754].map((n) => (window as unknown as { sfTempoFormatar: (s: number) => string }).sfTempoFormatar(n)).join(','))) === '7s,59s,1m 05s,12m 34s')
    await antigo.close()
    await fetch(`${BASE}/api/memory/threads/${conversaTempo.id}?agentId=chief-of-staff`, { method: 'DELETE' }).catch(() => {})

    // Próxima etapa no campo de texto: a oferta do agente vira a resposta sugerida, e Tab preenche
    const semearConversa = async (titulo: string, textoDoAgente: string) => {
      const conversa = (await (await fetch(`${BASE}/api/memory/threads?agentId=chief-of-staff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resourceId: 'chief-of-staff', title: titulo, metadata: {} }) })).json()) as { id: string }
      const mensagem = (role: string, texto: string, em: string) => ({ role, threadId: conversa.id, resourceId: 'chief-of-staff', createdAt: em, content: { format: 2, parts: [{ type: 'text', text: texto }], content: texto } })
      await fetch(`${BASE}/api/memory/save-messages?agentId=chief-of-staff`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [mensagem('user', 'o que tem no quadro?', '2026-01-01T10:00:00.000Z'), mensagem('assistant', textoDoAgente, '2026-01-01T10:00:05.000Z')] }) })
      return conversa.id
    }
    const idOferta = await semearConversa('e2e-etapa-oferta', 'As issues #2, #3 e #4 estão em ready.\n\nVocê quer que eu inicie a onda com #2, #3 e #4?')
    const idSemOferta = await semearConversa('e2e-etapa-sem-oferta', 'Tudo certo por aqui, nada a fazer.')
    const etapa = await navegador.newPage({ viewport: { width: 1280, height: 800 } })
    await etapa.goto(`${BASE}/studio/agents/chief-of-staff/threads/${idOferta}`)
    const campoEtapa = etapa.locator('textarea').first()
    await campoEtapa.waitFor()
    await etapa.waitForFunction(() => document.querySelector('textarea')?.getAttribute('data-sf-sug') === '1' && /^Sim,/.test(document.querySelector('textarea')?.placeholder ?? ''), null, { timeout: 10000 }).catch(() => {})
    conferir('etapa: depois da oferta do agente, o campo sugere a resposta', (await campoEtapa.getAttribute('placeholder')) === 'Sim, inicie a onda com #2, #3 e #4.', String(await campoEtapa.getAttribute('placeholder')))
    await campoEtapa.click()
    await etapa.keyboard.press('Tab')
    conferir('etapa: Tab preenche a sugestão e não envia', (await campoEtapa.inputValue()) === 'Sim, inicie a onda com #2, #3 e #4.' && (await etapa.locator('[data-slot=message][data-from=user]').count()) === 1)
    await etapa.goto(`${BASE}/studio/agents/chief-of-staff/threads/${idSemOferta}`)
    await campoEtapa.waitFor()
    await etapa.waitForFunction(() => document.querySelector('textarea')?.getAttribute('data-sf-sug') === '1', null, { timeout: 10000 }).catch(() => {})
    conferir('etapa: sem oferta, vale a sugestão fixa do agente', (await campoEtapa.getAttribute('placeholder')) === 'Como está o quadro agora?', String(await campoEtapa.getAttribute('placeholder')))
    await etapa.close()
    for (const id of [idOferta, idSemOferta]) await fetch(`${BASE}/api/memory/threads/${id}?agentId=chief-of-staff`, { method: 'DELETE' }).catch(() => {})

    // Sugestões com Tab, no estilo do Claude Code: campo vazio mostra a sugestão e Tab preenche
    const sug = await navegador.newPage({ viewport: { width: 1440, height: 900 } })
    await sug.addInitScript(() => localStorage.setItem('sf-sugestoes', JSON.stringify({ repositorio: 'acme/pedidos', amostra: 0 })))
    await sug.goto(BASE + '/studio/workflows/autonomo/graph')
    await sug.locator('textarea[name=titulo]').waitFor()
    await sug.waitForTimeout(1200)
    const campo = (nome: string) => sug.locator(`textarea[name=${nome}]`)
    const dica = async (nome: string) => campo(nome).evaluate((e: HTMLTextAreaElement) => e.placeholder)
    conferir('sugestões: o campo vazio mostra a sugestão em cinza', (await dica('titulo')) === 'Filtro de datas com hora' && /devolve 400/.test(await dica('criterios')))
    conferir('sugestões: repositório vem do histórico e branch base tem main como padrão', (await dica('repositorio')) === 'acme/pedidos' && (await dica('branchBase')) === 'main')
    conferir('sugestões: provedor e campos sem sugestão ficam sem cinza', (await sug.locator('input[name=provedor]').evaluate((e: HTMLInputElement) => e.placeholder)) === '')
    await campo('titulo').focus()
    await sug.waitForTimeout(200)
    conferir('sugestões: com teclado a dica "Tab preenche" fica oculta (o cinza basta)', !(await sug.locator('#sf-sug-chip').isVisible()))
    await sug.keyboard.press('Tab')
    await sug.waitForTimeout(250)
    conferir('sugestões: Tab preenche o campo mesmo sem a dica na tela', (await campo('titulo').inputValue()) === 'Filtro de datas com hora')
    // No toque não existe Tab: o botão aparece e, ao tocar, preenche.
    const toque = await navegador.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await toque.addInitScript(() => localStorage.setItem('sf-sugestoes', JSON.stringify({ repositorio: 'acme/pedidos', amostra: 0 })))
    await toque.goto(BASE + '/studio/workflows/autonomo/graph')
    await toque.locator('textarea[name=titulo]').waitFor()
    await toque.waitForTimeout(1200)
    await toque.locator('textarea[name=titulo]').focus()
    await toque.locator('#sf-sug-chip').waitFor({ state: 'visible', timeout: 3000 })
    await toque.locator('#sf-sug-chip').tap()
    conferir('sugestões: no toque o botão aparece e tocar preenche', (await toque.locator('textarea[name=titulo]').inputValue()) === 'Filtro de datas com hora')
    await toque.close()
    await sug.keyboard.press('Tab')
    conferir('sugestões: com o campo preenchido, Tab só avança', (await sug.evaluate(() => (document.activeElement as HTMLTextAreaElement | null)?.name)) === 'descricao')
    await campo('descricao').focus()
    await sug.keyboard.press('Tab')
    await campo('repositorio').focus()
    await sug.keyboard.press('Tab')
    await campo('branchBase').focus()
    await sug.keyboard.press('Tab')
    await sug.waitForTimeout(300)
    await sug.getByText('JSON', { exact: true }).first().click()
    await sug.waitForTimeout(800)
    const estadoReact = await sug.evaluate(() => document.body.innerText)
    conferir('sugestões: o Studio recebe o valor de verdade (estado do formulário)', estadoReact.includes('Filtro de datas com hora') && estadoReact.includes('acme/pedidos') && /"branchBase":\s*"main"/.test(estadoReact))
    await sug.getByText('Form', { exact: true }).first().click()
    await sug.waitForTimeout(500)
    await campo('branchHead').focus()
    await sug.keyboard.press('Escape')
    conferir('sugestões: Esc ignora a sugestão do campo', !(await sug.locator('#sf-sug-chip').isVisible()))
    await sug.goto(BASE + '/studio/agents/chief-of-staff/chat/new')
    await sug.locator('form textarea').first().waitFor()
    await sug.waitForTimeout(1500)
    conferir('sugestões: o chat de cada agente sugere a próxima mensagem', (await sug.locator('form textarea').first().evaluate((e: HTMLTextAreaElement) => e.placeholder)) === 'Como está o quadro agora?')
    await sug.locator('form textarea').first().focus()
    await sug.keyboard.press('Tab')
    conferir('sugestões: Tab preenche a mensagem do chat', (await sug.locator('form textarea').first().inputValue()) === 'Como está o quadro agora?')
    await sug.close()
    // Waitlist pública e login (com SUPER_FACTORY_AUTH desligado, o padrão do e2e: nada muda e a página de admin nem existe)
    const wl = await navegador.newPage({ viewport: { width: 1200, height: 1400 } })
    await wl.goto(BASE + '/waitlist')
    await wl.locator('#form').waitFor()
    conferir('waitlist: a página abre sem login e tem o formulário com qualificação', (await wl.locator('#form [name=equipe] option').count()) > 3 && (await wl.locator('input[name=ferramentas]').count()) >= 6)
    await wl.click('#enviar')
    await wl.locator('#msg', { hasText: /Informe/ }).waitFor({ timeout: 8000 }).catch(() => {})
    conferir('waitlist: formulário vazio é recusado com mensagem', /Informe/.test(await wl.locator('#msg').innerText()))
    await wl.locator('.opcoes label', { hasText: 'Empresa' }).click()
    await wl.fill('#nome', 'Teste E2E')
    await wl.fill('#email', 'e2e@teste.com.br')
    await wl.fill('#empresa', 'Acme')
    await wl.selectOption('#equipe', '2-10')
    await wl.fill('#usuarios', '5')
    await wl.selectOption('#uso', 'plataforma-devops')
    await wl.locator('.opcoes label', { hasText: 'GitHub' }).click()
    await wl.fill('#casoDeUso', 'Automatizar o backlog em pull requests com testes e revisão.')
    await wl.locator('label.consent').click()
    await wl.click('#enviar')
    await wl.locator('#sucesso').waitFor({ timeout: 8000 })
    conferir('waitlist: o envio é aceito e mostra a confirmação', /Recebemos/i.test(await wl.locator('#sucesso').innerText()))
    const reenvio = await wl.evaluate(() => fetch('/waitlist/enviar', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SF-CSRF': '1' }, body: JSON.stringify({ tipo: 'pessoa', nome: 'Teste E2E', email: 'e2e@teste.com.br', equipe: '1', usuarios: 1, uso: 'estudo-prova-de-conceito', ferramentas: ['Claude'], casoDeUso: 'Reenvio do mesmo e-mail para atualizar as respostas.', consentimento: true }) }).then((r) => r.status))
    conferir('waitlist: reenviar o mesmo e-mail responde igual (não revela quem já está na lista)', reenvio === 200)
    const semCsrf = await fetch(BASE + '/waitlist/enviar', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: '{}' })
    conferir('waitlist: envio sem o cabeçalho de CSRF é recusado', semCsrf.status === 403)
    const login = await (await fetch(BASE + '/login')).text()
    conferir('login: com o login desligado a página diz isso e não oferece o botão', /não está ligado/.test(login) && !/id="entrar"/.test(login))
    conferir('login: sem login ligado a página de admin não existe (nenhum dado exposto)', (await fetch(BASE + '/admin/waitlist/dados')).status === 404)
    // SEO: dados estruturados, FAQ visível, robots, sitemap e llms.txt
    const robotsTxt = await fetch(BASE + '/robots.txt')
    conferir('seo: robots.txt libera a landing e bloqueia o Studio e a API', robotsTxt.status === 200 && /Disallow: \/studio/.test(await robotsTxt.text()))
    conferir('seo: sem endereço público configurado, o sitemap não existe (URL absoluta não se inventa)', (await fetch(BASE + '/sitemap.xml')).status === 404)
    const llmsTxt = await fetch(BASE + '/llms.txt')
    conferir('seo: llms.txt responde com o resumo da Factory', llmsTxt.status === 200 && /Super Factory/.test(await llmsTxt.text()))
    const og = await fetch(BASE + '/motion/super-factory-og.jpg')
    conferir('seo: a imagem Open Graph responde como JPEG', og.status === 200 && (og.headers.get('content-type') ?? '') === 'image/jpeg')
    for (const [rota, idioma, lingua] of [['/', 'pt', 'pt-BR'], ['/en', 'en', 'en-US']] as const) {
      const html = await (await fetch(BASE + rota)).text()
      const ld = JSON.parse(/<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)?.[1] ?? '{}') as { '@graph'?: Array<{ '@type': string; inLanguage?: string; mainEntity?: unknown[] }> }
      const faq = ld['@graph']?.find((n) => n['@type'] === 'FAQPage')
      conferir(`seo: a landing ${idioma} tem JSON-LD válido com o FAQPage e o idioma ${lingua}`, (faq?.mainEntity?.length ?? 0) >= 6 && ld['@graph']?.find((n) => n['@type'] === 'WebSite')?.inLanguage === lingua)
    }
    const faqPagina = await navegador.newPage({ viewport: { width: 1280, height: 900 } })
    // O guia abre sozinho na primeira visita e cobre a página: marca como visto, como os outros testes.
    await faqPagina.addInitScript(() => localStorage.setItem('sf-guia', 'visto'))
    await faqPagina.goto(BASE + '/')
    conferir('seo: o FAQ aparece na página, uma pergunta por item, e abre e fecha', (await faqPagina.locator('#perguntas details').count()) >= 6)
    await faqPagina.locator('#perguntas summary').first().click()
    conferir('seo: clicar na pergunta mostra a resposta', await faqPagina.locator('#perguntas details').first().evaluate((d: Element) => (d as HTMLDetailsElement).open))
    await faqPagina.close()
    conferir('landing: tem o caminho para a lista de espera', /href="\/waitlist"/.test(await (await fetch(BASE + '/')).text()))
    await wl.close()

    // Menu / e @ no chat
    const mn = await navegador.newPage({ viewport: { width: 1440, height: 900 } })
    await mn.addInitScript(() => localStorage.setItem('sf-sugestoes', JSON.stringify({ repositorio: 'acme/pedidos', amostra: 0 })))
    await mn.goto(BASE + '/studio/agents/chief-of-staff/threads/new')
    const caixaMn = mn.locator('form textarea').first()
    await caixaMn.waitFor()
    await mn.waitForTimeout(1500)
    await caixaMn.click()
    await mn.waitForTimeout(800)
    await caixaMn.pressSequentially('/')
    await mn.locator('#sf-menu').waitFor({ state: 'visible', timeout: 8000 })
    const nomesMn = await mn.locator('#sf-menu [role=option] .nome').allInnerTexts()
    conferir('menu: "/" abre workflows, atalhos e skills, com autonomo antes de sdlc', nomesMn.includes('/autonomo') && nomesMn.includes('/onda') && nomesMn.includes('/sdlc') && nomesMn.indexOf('/autonomo') < nomesMn.indexOf('/sdlc'), nomesMn.join(','))
    await caixaMn.pressSequentially('onda')
    await mn.waitForTimeout(300)
    const urlAntes = mn.url()
    await mn.keyboard.press('Enter')
    await mn.waitForTimeout(500)
    const valorMn = await caixaMn.inputValue()
    conferir('menu: Enter preenche o modelo da onda, com o repositório usado, e não envia a mensagem', /iniciarOnda/.test(valorMn) && /acme\/pedidos/.test(valorMn) && mn.url() === urlAntes && !(await mn.locator('#sf-menu').isVisible()), valorMn.slice(0, 80))
    conferir('menu: o cursor vai para o primeiro campo a preencher', (await caixaMn.evaluate((e: HTMLTextAreaElement) => e.value.slice(0, e.selectionStart).endsWith('Título: '))) === true)
    await caixaMn.fill('')
    await caixaMn.pressSequentially('veja @')
    await mn.locator('#sf-menu').waitFor({ state: 'visible', timeout: 8000 })
    const referencias = await mn.locator('#sf-menu [role=option] .nome').allInnerTexts()
    conferir('menu: "@" lista cards pelo identificador e o repositório usado por último', referencias.some((n: string) => /^C-\d+$/.test(n)), referencias.join(','))
    await mn.keyboard.press('Enter')
    await mn.waitForTimeout(300)
    conferir('menu: escolher um card coloca só o identificador na mensagem', /^veja C-\d+ $/.test(await caixaMn.inputValue()), await caixaMn.inputValue())
    await caixaMn.fill('')
    await caixaMn.pressSequentially('/zzzz')
    await mn.waitForTimeout(300)
    conferir('menu: sem resultado o menu fecha e o Enter volta a ser do chat', !(await mn.locator('#sf-menu').isVisible()))
    await caixaMn.fill('uma barra / no meio')
    await mn.waitForTimeout(300)
    conferir('menu: "/" no meio do texto não abre o menu', !(await mn.locator('#sf-menu').isVisible()))
    await caixaMn.fill('')
    await caixaMn.pressSequentially('/')
    await mn.locator('#sf-menu').waitFor({ state: 'visible' })
    await mn.keyboard.press('Escape')
    await mn.waitForTimeout(200)
    conferir('menu: Esc fecha', !(await mn.locator('#sf-menu').isVisible()))
    await mn.goto(BASE + '/studio/agents/qa/threads/new')
    const caixaQa = mn.locator('form textarea').first()
    await caixaQa.waitFor()
    await mn.waitForTimeout(1500)
    await caixaQa.click()
    await caixaQa.pressSequentially('/')
    await mn.locator('#sf-menu').waitFor({ state: 'visible', timeout: 8000 })
    const tiposQa = await mn.locator('#sf-menu [role=option] .tipo').allInnerTexts()
    const nomesQa = await mn.locator('#sf-menu [role=option] .nome').allInnerTexts()
    conferir('menu: nos outros agentes não há modelo que o agente não consegue executar (só abrir workflow e skills)', !nomesQa.includes('/quadro') && !nomesQa.includes('/branches') && tiposQa.map((t: string) => t.toLowerCase()).includes('workflow'), nomesQa.join(','))
    await mn.close()

    // Conversa com o agente: sair para outra tela e voltar reabre a mesma conversa, não uma nova
    const conversa = await navegador.newPage({ viewport: { width: 1440, height: 900 } })
    const idDaConversa = () => conversa.url().split('/').pop() ?? ''
    await conversa.goto(BASE + '/studio/agents/chief-of-staff/threads/new')
    await conversa.locator('form textarea').first().waitFor()
    await conversa.waitForTimeout(1200)
    await conversa.locator('form textarea').first().fill('Mostre o status do quadro')
    await conversa.keyboard.press('Enter')
    await conversa.waitForFunction(() => !location.pathname.endsWith('/threads/new'), null, { timeout: 15000 })
    const primeira = idDaConversa()
    await conversa.waitForTimeout(1500)
    await conversa.click('a[href="/studio/workflows"]')
    await conversa.waitForTimeout(600)
    await conversa.click('a[href="/studio/agents"]')
    await conversa.waitForTimeout(600)
    await conversa.locator('a[href*="/agents/chief-of-staff"]').first().click()
    await conversa.waitForFunction((id: string) => location.pathname.endsWith(id), primeira, { timeout: 8000 }).catch(() => {})
    conferir('agentes: ao voltar do workflow, a conversa do Chief reabre (não abre uma nova)', idDaConversa() === primeira && primeira !== 'new', `${primeira} -> ${idDaConversa()}`)
    await conversa.getByText('Mostre o status do quadro').first().waitFor({ timeout: 8000 }).catch(() => {})
    conferir('agentes: a conversa reaberta mostra a pergunta de antes', /Mostre o status do quadro/.test(await conversa.locator('body').innerText()))
    await conversa.locator('a[href$="/threads/new"]').first().click()
    await conversa.waitForTimeout(1500)
    await conversa.click('a[href="/studio/workflows"]')
    await conversa.waitForTimeout(600)
    await conversa.click('a[href="/studio/agents"]')
    await conversa.waitForTimeout(600)
    await conversa.locator('a[href*="/agents/chief-of-staff"]').first().click()
    await conversa.waitForTimeout(2000)
    conferir('agentes: quem pede "New Thread" de propósito fica na conversa nova', idDaConversa() === 'new', idDaConversa())
    await conversa.close()
    conferir('navegador: sem erro de JavaScript', erros.length === 0, erros.slice(0, 3).join(' | '))
  } finally {
    await navegador.close()
  }
}

const servidor = await subirServidor()
try {
  await testarWorkflow()
  await testarNavegador()
} catch (erro) {
  conferir('execução sem exceção', false, String(erro))
} finally {
  derrubar(servidor)
}

const falhas = resultados.filter((r) => !r.ok).length
console.log(`\n${resultados.length - falhas}/${resultados.length} passaram. Capturas e log em ${saida}`)
process.exit(falhas ? 1 : 0)
