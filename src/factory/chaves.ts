// Chaves e acessos guardados pelo painel (/configuracoes).
// - Lista fechada de nomes: o painel nunca grava uma variável qualquer.
// - Criptografadas em disco (AES-256-GCM). A chave mestra vem de SUPER_FACTORY_MASTER_KEY;
//   sem ela, nasce um arquivo ao lado do cofre (menos seguro, e o painel avisa).
// - O valor nunca volta para a tela. Nenhuma função daqui devolve ou registra um segredo.
// - Valem na hora: o valor salvo vai para process.env, que o código lê a cada chamada.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { segmento } from './guards.ts'
import { catalogoDeProvedores, lerModelo, modeloNoCatalogo, modelosDosProvedores, provedorExiste, provedorPorVariavel, provedoresConfigurados, variaveisDoProvedor } from './provedores.ts'

export type Definicao = {
  nome: string
  rotulo: string
  grupo: 'modelo' | 'papel' | 'repositorio'
  secreto: boolean
  ajuda: string
  autonomo?: boolean
  /** Veio do catálogo de provedores pelo botão "+" (não é um cartão fixo). */
  adicionado?: boolean
  /** Exemplo para o campo vazio (só para valores que não são segredo). */
  exemplo?: string
  docUrl?: string | null
}

export const MODELO_PADRAO_DO_CONSTRUTOR = 'anthropic/claude-sonnet-5-5'

/** Outras variáveis que o provedor aceita para a mesma chave (o cartão aparece configurado com qualquer uma). */
const APELIDOS: Record<string, string[]> = { GOOGLE_API_KEY: ['GOOGLE_GENERATIVE_AI_API_KEY'] }

export const DEFINICOES: Definicao[] = [
  { nome: 'ANTHROPIC_API_KEY', rotulo: 'Anthropic (Claude)', grupo: 'modelo', secreto: true, ajuda: 'Libera os modelos Claude. O construtor usa Claude por padrão; com outro modelo no papel do construtor, esta chave passa a ser opcional.' },
  { nome: 'OPENAI_API_KEY', rotulo: 'OpenAI', grupo: 'modelo', secreto: true, ajuda: 'Opcional. Libera os modelos da OpenAI no chat do Studio.' },
  { nome: 'GOOGLE_API_KEY', rotulo: 'Google (Gemini)', grupo: 'modelo', secreto: true, ajuda: 'Opcional. Libera os modelos do Gemini no chat do Studio.' },
  { nome: 'OPENROUTER_API_KEY', rotulo: 'OpenRouter', grupo: 'modelo', secreto: true, docUrl: 'https://openrouter.ai/models', ajuda: 'Opcional. Uma chave só para centenas de modelos (Claude, GPT, Gemini, DeepSeek, Qwen, Kimi…). Use como openrouter/<fornecedor>/<modelo>, por exemplo openrouter/anthropic/claude-sonnet-5.5, nos papéis abaixo ou no chat do Studio.' },
  { nome: 'SUPER_FACTORY_BUILDER_MODEL', rotulo: 'Construtor (escreve o código dos cards)', grupo: 'papel', secreto: false, exemplo: MODELO_PADRAO_DO_CONSTRUTOR, ajuda: `Formato provedor/modelo, por exemplo openrouter/anthropic/claude-sonnet-5.5 ou deepseek/deepseek-v4-pro (o campo sugere os modelos dos provedores com chave). Vazio: ${MODELO_PADRAO_DO_CONSTRUTOR}. A chave do provedor precisa estar salva acima. Vale no próximo card.` },
  { nome: 'SUPER_FACTORY_MODEL', rotulo: 'Chat (Chief e agentes)', grupo: 'papel', secreto: false, exemplo: 'anthropic/claude-sonnet-5-5', ajuda: 'Formato provedor/modelo. Vazio: o primeiro provedor com chave entre OpenAI, Anthropic, Google e OpenRouter. Vale na próxima mensagem.' },
  { nome: 'SUPER_FACTORY_REVIEWER_MODEL', rotulo: 'Revisor e Improver', grupo: 'papel', secreto: false, exemplo: 'anthropic/claude-opus-5-5', ajuda: 'Formato provedor/modelo, ou "mesmo" para usar o do chat. Vazio: claude-opus-5-5 com a chave da Anthropic, senão o do chat. Um juiz de outro modelo tende a concordar menos com o construtor.' },
  { nome: 'GITHUB_TOKEN', rotulo: 'GitHub: token', grupo: 'repositorio', secreto: true, autonomo: true, ajuda: 'Token fine-grained só nos repositórios da Factory: Contents, Pull requests e Issues com Read and write.' },
  { nome: 'GITHUB_PROJECT_TOKEN', rotulo: 'GitHub: token do Project', grupo: 'repositorio', secreto: true, ajuda: 'Opcional. Para ler e organizar o GitHub Project. Project de usuário exige token clássico com os escopos repo e project; sem esta chave, vale o token do GitHub acima.' },
  { nome: 'AZURE_DEVOPS_ORG', rotulo: 'Azure DevOps: organização', grupo: 'repositorio', secreto: false, autonomo: true, ajuda: 'Só o nome da organização, o trecho depois de dev.azure.com/.' },
  { nome: 'AZURE_DEVOPS_PAT', rotulo: 'Azure DevOps: PAT', grupo: 'repositorio', secreto: true, autonomo: true, ajuda: 'PAT com validade curta, escopos Code (Read & write) e Work Items (Read & write).' },
]

export function definicao(nome: string): Definicao | undefined {
  const fixa = DEFINICOES.find((item) => item.nome === nome)
  if (fixa) return fixa
  // Botão "+": só a variável de chave de um provedor do catálogo (lista fechada, vinda do Mastra).
  const p = provedorPorVariavel(nome)
  if (!p) return undefined
  const exemplo = p.exemplos[0] ? `, por exemplo ${p.id}/${p.exemplos[0]}` : ''
  return { nome: p.variavel, rotulo: p.nome, grupo: 'modelo', secreto: true, adicionado: true, docUrl: p.docUrl, ajuda: `Use os modelos como ${p.id}/<modelo>${exemplo} (${p.modelos} no catálogo), no chat do Studio ou nos papéis abaixo.` }
}

/** Provedor do modelo do construtor (o que o modo autônomo exige ter chave). */
export function provedorDoConstrutor(ambiente: NodeJS.ProcessEnv = process.env): string {
  return lerModelo(ambiente.SUPER_FACTORY_BUILDER_MODEL?.trim() || MODELO_PADRAO_DO_CONSTRUTOR)?.provedor ?? 'anthropic'
}

// ---------- cofre criptografado ----------

type Conteudo = Record<string, { valor: string; em: string; por: string }>
type Arquivo = { v: 1; iv: string; tag: string; dados: string }

const AAD = Buffer.from('super-factory:chaves:v1')
const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function caminhoDoCofre(): string {
  return process.env.SUPER_FACTORY_KEYS_PATH?.trim() || path.join(raiz, 'data', 'chaves.enc.json')
}

function caminhoDaChaveMestra(): string {
  return path.join(path.dirname(caminhoDoCofre()), 'chaves.key')
}

function chaveDoAmbiente(): Buffer | null {
  const bruto = process.env.SUPER_FACTORY_MASTER_KEY?.trim()
  if (!bruto) return null
  const bytes = Buffer.from(bruto, 'base64')
  return bytes.length === 32 ? bytes : crypto.createHash('sha256').update(bruto).digest()
}

function chaveDoArquivo(criar: boolean): Buffer | null {
  const alvo = caminhoDaChaveMestra()
  try {
    const bytes = Buffer.from(fs.readFileSync(alvo, 'utf8').trim(), 'base64')
    if (bytes.length === 32) return bytes
  } catch {}
  if (!criar) return null
  fs.mkdirSync(path.dirname(alvo), { recursive: true })
  const nova = crypto.randomBytes(32)
  fs.writeFileSync(alvo, nova.toString('base64'), { mode: 0o600 })
  return nova
}

export function cifrar(conteudo: Conteudo, chave: Buffer): Arquivo {
  const iv = crypto.randomBytes(12)
  const cifra = crypto.createCipheriv('aes-256-gcm', chave, iv)
  cifra.setAAD(AAD)
  const dados = Buffer.concat([cifra.update(JSON.stringify(conteudo), 'utf8'), cifra.final()])
  return { v: 1, iv: iv.toString('base64'), tag: cifra.getAuthTag().toString('base64'), dados: dados.toString('base64') }
}

export function decifrar(arquivo: Arquivo, chave: Buffer): Conteudo {
  const decifra = crypto.createDecipheriv('aes-256-gcm', chave, Buffer.from(arquivo.iv, 'base64'))
  decifra.setAAD(AAD)
  decifra.setAuthTag(Buffer.from(arquivo.tag, 'base64'))
  const texto = Buffer.concat([decifra.update(Buffer.from(arquivo.dados, 'base64')), decifra.final()]).toString('utf8')
  return JSON.parse(texto) as Conteudo
}

export type Cofre = { conteudo: Conteudo; chaveDe: 'ambiente' | 'arquivo'; corrompido: boolean }

export function lerCofre(): Cofre {
  const doAmbiente = chaveDoAmbiente()
  const preferida: 'ambiente' | 'arquivo' = doAmbiente ? 'ambiente' : 'arquivo'
  let bruto: string
  try {
    bruto = fs.readFileSync(caminhoDoCofre(), 'utf8')
  } catch {
    return { conteudo: {}, chaveDe: preferida, corrompido: false }
  }
  let arquivo: Arquivo
  try {
    arquivo = JSON.parse(bruto) as Arquivo
  } catch {
    return { conteudo: {}, chaveDe: preferida, corrompido: true }
  }
  const candidatas: Array<['ambiente' | 'arquivo', Buffer | null]> = [
    ['ambiente', doAmbiente],
    ['arquivo', chaveDoArquivo(false)],
  ]
  for (const [origem, chave] of candidatas) {
    if (!chave) continue
    try {
      const conteudo = decifrar(arquivo, chave)
      // Migração: o cofre foi criado com a chave do arquivo e a chave mestra do ambiente chegou depois.
      if (origem === 'arquivo' && doAmbiente) gravar(conteudo, doAmbiente)
      return { conteudo, chaveDe: origem === 'arquivo' && doAmbiente ? 'ambiente' : origem, corrompido: false }
    } catch {}
  }
  return { conteudo: {}, chaveDe: preferida, corrompido: true }
}

function gravar(conteudo: Conteudo, chave: Buffer): void {
  const alvo = caminhoDoCofre()
  fs.mkdirSync(path.dirname(alvo), { recursive: true })
  const temporario = `${alvo}.${process.pid}.tmp`
  fs.writeFileSync(temporario, JSON.stringify(cifrar(conteudo, chave)), { mode: 0o600 })
  fs.renameSync(temporario, alvo)
}

function gravarCofre(conteudo: Conteudo): void {
  gravar(conteudo, chaveDoAmbiente() ?? (chaveDoArquivo(true) as Buffer))
}

// ---------- ambiente ----------

const originais = new Map<string, string | undefined>()

/** Põe os valores do cofre em process.env e devolve ao original o que saiu do cofre. */
export function aplicarNoAmbiente(conteudo: Conteudo): void {
  // Os fixos, os do catálogo que estão no cofre e os que saíram dele (para devolver o valor original).
  const nomes = new Set([...DEFINICOES.map((d) => d.nome), ...Object.keys(conteudo).filter((n) => definicao(n)), ...originais.keys()])
  for (const nome of nomes) {
    const item = conteudo[nome]
    if (item) {
      if (!originais.has(nome)) originais.set(nome, process.env[nome])
      process.env[nome] = item.valor
    } else if (originais.has(nome)) {
      const antes = originais.get(nome)
      if (antes === undefined) delete process.env[nome]
      else process.env[nome] = antes
      originais.delete(nome)
    }
  }
}

/** Chamado na subida: o que o painel salvou vale mais que o .env. */
export function carregarChavesSalvas(): Cofre {
  const cofre = lerCofre()
  if (!cofre.corrompido) aplicarNoAmbiente(cofre.conteudo)
  return cofre
}

// ---------- estado para a tela (nunca traz um segredo) ----------

export type ItemDeStatus = {
  nome: string
  rotulo: string
  grupo: Definicao['grupo']
  secreto: boolean
  ajuda: string
  autonomo: boolean
  configurada: boolean
  origem: 'painel' | 'ambiente' | null
  em: string | null
  por: string | null
  valor: string | null
  adicionado: boolean
  exemplo: string | null
  docUrl: string | null
}

export type ItemDoCatalogo = { id: string; nome: string; variavel: string; exemplos: string[]; modelos: number; docUrl: string | null; ajuda: string; naLista: boolean }

export function estadoDasChaves(): { itens: ItemDeStatus[]; modelos: string[]; catalogo: ItemDoCatalogo[]; cofre: { chaveDe: Cofre['chaveDe']; corrompido: boolean } } {
  const cofre = lerCofre()
  const noAmbiente = (nome: string) => (originais.has(nome) ? originais.get(nome) : process.env[nome])?.trim()
  // A chave que o construtor exige é a do provedor do modelo dele (Anthropic por padrão).
  const doConstrutor = new Set(variaveisDoProvedor(provedorDoConstrutor()))
  const item = (def: Definicao): ItemDeStatus => {
    const salvo = cofre.conteudo[def.nome]
    // Apelidos aceitos pelo provedor (GOOGLE_GENERATIVE_AI_API_KEY vale como a do Google).
    const doAmbiente = [def.nome, ...(APELIDOS[def.nome] ?? [])].map(noAmbiente).find(Boolean)
    const origem = salvo ? 'painel' : doAmbiente ? 'ambiente' : null
    const valorAtual = salvo?.valor ?? doAmbiente ?? null
    const exigida = def.grupo === 'modelo' ? doConstrutor.has(def.nome) : Boolean(def.autonomo)
    return {
      nome: def.nome,
      rotulo: def.rotulo,
      grupo: def.grupo,
      secreto: def.secreto,
      ajuda: exigida && def.grupo === 'modelo' ? `Obrigatória no modo autônomo: é o provedor do construtor. ${def.ajuda}` : def.ajuda,
      autonomo: exigida,
      configurada: origem !== null,
      origem,
      em: salvo?.em ?? null,
      por: salvo?.por ?? null,
      valor: def.secreto ? null : valorAtual,
      adicionado: Boolean(def.adicionado),
      exemplo: def.exemplo ?? null,
      docUrl: def.docUrl ?? null,
    }
  }
  const catalogo = catalogoDeProvedores()
  // Adicionados: os do catálogo com chave no cofre ou no .env, mais o do construtor (para aparecer como faltando).
  const adicionados = catalogo.filter((p) => cofre.conteudo[p.variavel] || noAmbiente(p.variavel) || doConstrutor.has(p.variavel)).map((p) => definicao(p.variavel)!)
  const fixosDeModelo = DEFINICOES.filter((d) => d.grupo === 'modelo')
  const itens = [...fixosDeModelo, ...adicionados, ...DEFINICOES.filter((d) => d.grupo !== 'modelo')].map(item)
  // Já tem cartão na tela (configurado ou faltando): fica fora da busca do "+", para não abrir um segundo formulário.
  const naLista = new Set(itens.map((i) => i.nome))
  // Sugestões para os campos de papel: os modelos dos provedores que já têm chave (painel ou .env).
  const provedoresComChave = provedoresConfigurados(new Set(itens.filter((i) => i.configurada && i.grupo === 'modelo').map((i) => i.nome)))
  return {
    itens,
    modelos: modelosDosProvedores(provedoresComChave),
    catalogo: catalogo.map((p) => ({ id: p.id, nome: p.nome, variavel: p.variavel, exemplos: p.exemplos, modelos: p.modelos, docUrl: p.docUrl, ajuda: definicao(p.variavel)!.ajuda, naLista: naLista.has(p.variavel) })),
    cofre: { chaveDe: cofre.chaveDe, corrompido: cofre.corrompido },
  }
}

// ---------- validação ----------

export function validarValor(nome: string, valor: unknown): string {
  const def = definicao(nome)
  if (!def) throw new Error('Esta chave não existe no painel.')
  if (typeof valor !== 'string') throw new Error('Cole o valor da chave.')
  const limpo = valor.trim()
  if (def.nome === 'AZURE_DEVOPS_ORG') {
    try {
      return segmento(limpo.replace(/^https:\/\/dev\.azure\.com\//i, '').replace(/\/.*$/, ''), 'Organização')
    } catch {
      throw new Error('A organização usa só letras, números, ponto, hífen e sublinhado.')
    }
  }
  if (def.grupo === 'papel') {
    if (def.nome === 'SUPER_FACTORY_REVIEWER_MODEL' && limpo.toLowerCase() === 'mesmo') return 'mesmo'
    const partes = lerModelo(limpo)
    if (!partes) throw new Error('Escreva o modelo como provedor/modelo, por exemplo deepseek/deepseek-v4-pro.')
    if (!provedorExiste(partes.provedor)) throw new Error(`O provedor "${partes.provedor}" não existe no catálogo de modelos. Confira o nome antes da barra.`)
    return limpo
  }
  if (limpo.length < 8 || limpo.length > 500) throw new Error('O valor parece curto ou longo demais para uma chave.')
  if (!/^[\x21-\x7E]+$/.test(limpo)) throw new Error('A chave não pode ter espaços, quebras de linha ou caracteres especiais. Copie de novo, sem sobras.')
  return limpo
}

// ---------- teste contra o provedor ----------

export type ResultadoDoTeste = { ok: boolean; estado: 'valida' | 'invalida' | 'sem-resposta' | 'incompleta'; mensagem: string }

const PRAZO_MS = 8000

export async function testarChave(
  nome: string,
  valor: string,
  deps: { fetch?: typeof fetch; org?: string } = {},
): Promise<ResultadoDoTeste> {
  const buscar = deps.fetch ?? fetch
  const pedir = async (url: string, headers: Record<string, string>, quem: string, init: { method?: string; body?: string } = {}) => {
    try {
      return { resposta: await buscar(url, { headers, signal: AbortSignal.timeout(PRAZO_MS), ...init }), quem }
    } catch {
      return { resposta: null, quem }
    }
  }
  const julgar = (r: { resposta: Response | null; quem: string }, ok: (r: Response) => Promise<string> | string): Promise<ResultadoDoTeste> | ResultadoDoTeste => {
    if (!r.resposta) return { ok: false, estado: 'sem-resposta', mensagem: `Não consegui falar com ${r.quem} (rede ou tempo esgotado). Dá para salvar sem testar.` }
    const status = r.resposta.status
    if (status === 401 || status === 403 || status === 203) return { ok: false, estado: 'invalida', mensagem: `${r.quem} recusou a chave (${status}). Confira se copiou inteira e se ela tem permissão.` }
    if (status >= 200 && status < 300) {
      return Promise.resolve(ok(r.resposta)).then((mensagem) => ({ ok: true, estado: 'valida' as const, mensagem }))
    }
    return { ok: false, estado: 'sem-resposta', mensagem: `${r.quem} respondeu ${status}. Tente de novo em instantes.` }
  }

  switch (nome) {
    case 'ANTHROPIC_API_KEY':
      return julgar(await pedir('https://api.anthropic.com/v1/models?limit=1', { 'x-api-key': valor, 'anthropic-version': '2023-06-01' }, 'a Anthropic'), () => 'A Anthropic reconheceu a chave.')
    case 'OPENAI_API_KEY':
      return julgar(await pedir('https://api.openai.com/v1/models', { Authorization: `Bearer ${valor}` }, 'a OpenAI'), () => 'A OpenAI reconheceu a chave.')
    case 'GOOGLE_API_KEY':
      return julgar(await pedir('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { 'x-goog-api-key': valor }, 'o Google'), () => 'O Google reconheceu a chave.')
    case 'OPENROUTER_API_KEY':
      // A lista de modelos do OpenRouter é pública: o teste certo é o endpoint da própria chave.
      return julgar(await pedir('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${valor}` }, 'o OpenRouter'), () => 'O OpenRouter reconheceu a chave.')
    case 'GITHUB_TOKEN':
      return julgar(
        await pedir('https://api.github.com/user', { Authorization: `Bearer ${valor}`, Accept: 'application/vnd.github+json', 'User-Agent': 'super-factory' }, 'o GitHub'),
        async (r) => {
          const corpo = (await r.json().catch(() => ({}))) as { login?: unknown }
          return typeof corpo.login === 'string' ? `O GitHub reconheceu o token (conta ${corpo.login.slice(0, 40)}).` : 'O GitHub reconheceu o token.'
        },
      )
    case 'GITHUB_PROJECT_TOKEN': {
      const resultado = await julgar(
        await pedir('https://api.github.com/graphql', { Authorization: `Bearer ${valor}`, 'Content-Type': 'application/json', 'User-Agent': 'super-factory' }, 'o GitHub', { method: 'POST', body: JSON.stringify({ query: '{ viewer { login } }' }) }),
        async (r) => {
          const corpo = (await r.json().catch(() => ({}))) as { data?: { viewer?: { login?: unknown } } }
          const conta = typeof corpo.data?.viewer?.login === 'string' ? ` (conta ${corpo.data.viewer.login.slice(0, 40)})` : ''
          // Token clássico lista os escopos num cabeçalho. Sem "project" ele lê o repositório mas não o Project.
          const escopos = r.headers.get('x-oauth-scopes')
          if (escopos !== null && !/(^|,\s*)(read:)?project(\s*,|$)/.test(escopos)) return `SEM_ESCOPO${conta}`
          return `O GitHub reconheceu o token${conta}. Falta conferir o acesso ao Project na primeira leitura.`
        },
      )
      if (resultado.ok && resultado.mensagem.startsWith('SEM_ESCOPO')) {
        return { ok: false, estado: 'invalida', mensagem: 'O token não tem o escopo "project". Gere um token clássico com os escopos repo e project.' }
      }
      return resultado
    }
    case 'AZURE_DEVOPS_ORG':
      return { ok: true, estado: 'valida', mensagem: 'Nome aceito. Ele é conferido junto com o PAT.' }
    case 'AZURE_DEVOPS_PAT': {
      const org = (deps.org ?? process.env.AZURE_DEVOPS_ORG ?? '').trim()
      if (!org) return { ok: false, estado: 'incompleta', mensagem: 'Salve primeiro o nome da organização do Azure DevOps.' }
      let alvo: string
      try {
        alvo = segmento(org, 'Organização')
      } catch {
        return { ok: false, estado: 'incompleta', mensagem: 'O nome da organização está inválido.' }
      }
      const basico = Buffer.from(`:${valor}`).toString('base64')
      return julgar(await pedir(`https://dev.azure.com/${alvo}/_apis/projects?$top=1&api-version=7.1`, { Authorization: `Basic ${basico}`, Accept: 'application/json' }, 'o Azure DevOps'), () => `O Azure DevOps reconheceu o PAT na organização ${alvo}.`)
    }
    case 'SUPER_FACTORY_BUILDER_MODEL':
    case 'SUPER_FACTORY_MODEL':
    case 'SUPER_FACTORY_REVIEWER_MODEL':
      return conferirModelo(valor)
    default: {
      const p = provedorPorVariavel(nome)
      if (!p) return { ok: false, estado: 'invalida', mensagem: 'Esta chave não existe no painel.' }
      // OpenRouter lista modelos sem chave: o teste certo é o endpoint da própria chave.
      if (p.id === 'openrouter') return julgar(await pedir('https://openrouter.ai/api/v1/key', { Authorization: `Bearer ${valor}` }, 'o OpenRouter'), () => 'O OpenRouter reconheceu a chave.')
      if (!p.url) return { ok: false, estado: 'sem-resposta', mensagem: `${p.nome} não tem teste automático aqui. Dá para salvar sem testar; o primeiro uso confirma.` }
      const r = await pedir(`${p.url.replace(/\/+$/, '')}/models`, { Authorization: `Bearer ${valor}`, Accept: 'application/json' }, p.nome)
      // Sem /models (404/405): não dá para confirmar, mas também não é recusa.
      if (r.resposta && (r.resposta.status === 404 || r.resposta.status === 405)) return { ok: false, estado: 'sem-resposta', mensagem: `${p.nome} não tem como conferir a chave por aqui. Dá para salvar sem testar; o primeiro uso confirma.` }
      return julgar(r, () => `${p.nome} reconheceu a chave.`)
    }
  }
}

/** Modelo de um papel: o provedor existe, a chave dele está configurada e, se possível, o modelo está no catálogo. */
function conferirModelo(valor: string): ResultadoDoTeste {
  if (valor === 'mesmo') return { ok: true, estado: 'valida', mensagem: 'O revisor usa o mesmo modelo do chat.' }
  const partes = lerModelo(valor)
  if (!partes || !provedorExiste(partes.provedor)) return { ok: false, estado: 'invalida', mensagem: 'Provedor desconhecido. Use provedor/modelo, por exemplo deepseek/deepseek-v4-pro.' }
  const variaveis = variaveisDoProvedor(partes.provedor)
  if (!variaveis.some((v) => process.env[v]?.trim())) {
    const rotulo = provedorPorVariavel(variaveis[0] ?? '')?.nome ?? partes.provedor
    return { ok: false, estado: 'incompleta', mensagem: `Salve antes a chave de ${rotulo} (${variaveis[0] ?? 'sem variável'})${provedorPorVariavel(variaveis[0] ?? '') ? ': use o + Adicionar provedor' : ''}.` }
  }
  if (!modeloNoCatalogo(partes.provedor, partes.modelo)) return { ok: false, estado: 'sem-resposta', mensagem: `"${partes.modelo}" não está no catálogo de ${partes.provedor} desta versão. Se o nome estiver certo (modelo novo), salve mesmo assim; o primeiro uso confirma.` }
  return { ok: true, estado: 'valida', mensagem: `Modelo do catálogo, com a chave de ${partes.provedor} configurada.` }
}

// ---------- gravar e remover ----------

export function salvarChave(nome: string, valor: string, por: string): void {
  validarValor(nome, valor)
  const cofre = lerCofre()
  if (cofre.corrompido) throw new Error('O arquivo de chaves não abriu com a chave mestra atual. Nada foi gravado, para não perder o que existe.')
  const conteudo = { ...cofre.conteudo, [nome]: { valor, em: new Date().toISOString(), por: por.slice(0, 32) } }
  gravarCofre(conteudo)
  aplicarNoAmbiente(conteudo)
}

export function removerChave(nome: string): void {
  if (!definicao(nome)) throw new Error('Esta chave não existe no painel.')
  const cofre = lerCofre()
  if (cofre.corrompido) throw new Error('O arquivo de chaves não abriu com a chave mestra atual. Nada foi alterado.')
  const { [nome]: _removida, ...resto } = cofre.conteudo
  gravarCofre(resto)
  aplicarNoAmbiente(resto)
}

// ---------- segredos dos MCPs instalados pelo usuário ----------
// Moram no mesmo cofre criptografado, num espaço de nomes próprio (MCP__<id>__<NOME>).
// Nunca vão para process.env, não aparecem na lista de chaves e só saem daqui para o
// subprocesso ou o cabeçalho do próprio MCP, no momento de conectar.

const ID_DE_MCP = /^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/
const NOME_DE_SEGREDO = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

function nomeNoCofre(id: string, nome: string): string {
  if (!ID_DE_MCP.test(id)) throw new Error('Identificador de MCP inválido.')
  if (!NOME_DE_SEGREDO.test(nome)) throw new Error('Nome de segredo inválido.')
  return `MCP__${id}__${nome}`
}

export function validarSegredoDeMcp(valor: unknown): string {
  if (typeof valor !== 'string') throw new Error('Cole o valor do segredo.')
  const limpo = valor.trim()
  if (limpo.length < 1 || limpo.length > 4096) throw new Error('O segredo está vazio ou grande demais.')
  if (!/^[\x20-\x7E]+$/.test(limpo)) throw new Error('O segredo não pode ter quebras de linha nem caracteres especiais. Copie de novo, sem sobras.')
  return limpo
}

/** Valores para conectar. Uso interno do gerente de MCPs: nunca devolva isto numa resposta HTTP. */
export function segredosDoMcp(id: string): Record<string, string> {
  const prefixo = nomeNoCofre(id, 'x').slice(0, -1)
  const saida: Record<string, string> = {}
  const cofre = lerCofre()
  if (cofre.corrompido) return saida
  for (const [nome, item] of Object.entries(cofre.conteudo)) {
    if (nome.startsWith(prefixo)) saida[nome.slice(prefixo.length)] = item.valor
  }
  return saida
}

/** Só os nomes que têm valor guardado. É isto que a tela pode saber. */
export function nomesDeSegredosDoMcp(id: string): string[] {
  return Object.keys(segredosDoMcp(id))
}

export function salvarSegredosDoMcp(id: string, valores: Record<string, string>, por: string): void {
  const cofre = lerCofre()
  if (cofre.corrompido) throw new Error('O arquivo de chaves não abriu com a chave mestra atual. Nada foi gravado, para não perder o que existe.')
  const conteudo = { ...cofre.conteudo }
  for (const [nome, valor] of Object.entries(valores)) {
    conteudo[nomeNoCofre(id, nome)] = { valor: validarSegredoDeMcp(valor), em: new Date().toISOString(), por: por.slice(0, 32) }
  }
  gravarCofre(conteudo)
}

export function removerSegredosDoMcp(id: string, nomes?: string[]): void {
  const cofre = lerCofre()
  if (cofre.corrompido) throw new Error('O arquivo de chaves não abriu com a chave mestra atual. Nada foi alterado.')
  const prefixo = nomeNoCofre(id, 'x').slice(0, -1)
  const alvo = nomes ? new Set(nomes.map((nome) => nomeNoCofre(id, nome))) : null
  const conteudo: Conteudo = {}
  for (const [nome, item] of Object.entries(cofre.conteudo)) {
    const sai = nome.startsWith(prefixo) && (!alvo || alvo.has(nome))
    if (!sai) conteudo[nome] = item
  }
  gravarCofre(conteudo)
}
