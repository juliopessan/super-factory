// Provedores de modelo que o painel aceita pelo botão "+": o catálogo do roteador de modelos do Mastra
// (DeepSeek, OpenRouter, Groq, Mistral, xAI e outros), filtrado para os que funcionam com UMA chave.
// - A lista fechada continua: o painel só grava a variável de chave de um provedor deste catálogo,
//   nunca um nome qualquer, e nunca uma variável de repositório, da Factory ou do sistema.
// - Os modelos se escrevem como provedor/modelo (deepseek/deepseek-v4-pro, openrouter/anthropic/claude-...).

import { PROVIDER_REGISTRY } from '@mastra/core/llm'

export type ProvedorDoCatalogo = {
  id: string
  nome: string
  variavel: string
  /** Base da API compatível com OpenAI, quando o provedor tem uma (é onde a chave é testada). */
  url: string | null
  docUrl: string | null
  modelos: number
  exemplos: string[]
}

type Registro = { name?: string; apiKeyEnvVar?: string | string[]; url?: string; docUrl?: string; models?: string[]; gateway?: string }

/** Provedores que já têm cartão fixo no painel. */
export const PROVEDORES_FIXOS = new Set(['anthropic', 'openai', 'google', 'openrouter'])

const NOME_DE_CHAVE = /^[A-Z][A-Z0-9_]{2,60}_(API_KEY|TOKEN|PAT|KEY)$/
// Nunca pelo catálogo: credenciais de repositório, variáveis da Factory, do Mastra, do Node e do npm.
const PROIBIDA = /^(GITHUB_|AZURE_DEVOPS|SUPER_FACTORY|FACTORY_|MASTRA_|NODE_|NPM_|DOCKER_)/

function registro(): Record<string, Registro> {
  return PROVIDER_REGISTRY as unknown as Record<string, Registro>
}

let cache: ProvedorDoCatalogo[] | null = null

/** O catálogo, em ordem alfabética do nome. Só provedores com uma única chave e sem endereço que dependa de outra variável. */
export function catalogoDeProvedores(): ProvedorDoCatalogo[] {
  if (cache) return cache
  const saida: ProvedorDoCatalogo[] = []
  for (const [id, r] of Object.entries(registro())) {
    if (PROVEDORES_FIXOS.has(id) || typeof r.apiKeyEnvVar !== 'string') continue
    const variavel = r.apiKeyEnvVar
    if (!NOME_DE_CHAVE.test(variavel) || PROIBIDA.test(variavel)) continue
    if (r.url && r.url.includes('${')) continue
    const modelos = Array.isArray(r.models) ? r.models : []
    saida.push({ id, nome: (r.name ?? id).slice(0, 60), variavel, url: r.url ?? null, docUrl: r.docUrl ?? null, modelos: modelos.length, exemplos: modelos.slice(0, 3) })
  }
  cache = saida.sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'))
  return cache
}

export function provedorPorVariavel(variavel: string): ProvedorDoCatalogo | undefined {
  return catalogoDeProvedores().find((p) => p.variavel === variavel)
}

export function provedorPorId(id: string): ProvedorDoCatalogo | undefined {
  return catalogoDeProvedores().find((p) => p.id === id)
}

/** Variáveis de chave de qualquer provedor do registro (inclusive os fixos), para saber se o modelo escolhido tem chave. */
export function variaveisDoProvedor(id: string): string[] {
  const r = registro()[id]
  if (!r) return []
  const v = r.apiKeyEnvVar
  return (Array.isArray(v) ? v : v ? [v] : []).filter((x) => NOME_DE_CHAVE.test(x) && !x.endsWith('_SITE_ID'))
}

export function provedorExiste(id: string): boolean {
  return Boolean(registro()[id])
}

export function modeloNoCatalogo(id: string, modelo: string): boolean {
  return (registro()[id]?.models ?? []).includes(modelo)
}

const MODELO = /^([a-z0-9][a-z0-9._-]{0,40})\/([A-Za-z0-9][A-Za-z0-9._:@/-]{0,159})$/

/** provedor/modelo → partes; null se o formato não serve. */
export function lerModelo(texto: string): { provedor: string; modelo: string } | null {
  const m = texto.trim().match(MODELO)
  return m ? { provedor: m[1]!, modelo: m[2]! } : null
}

/** A chave do provedor deste modelo está configurada (painel ou .env)? Modelo sem provedor conhecido devolve false. */
export function temChaveDoModelo(modelo: string, ambiente: NodeJS.ProcessEnv = process.env): boolean {
  const partes = lerModelo(modelo)
  if (!partes) return false
  return variaveisDoProvedor(partes.provedor).some((v) => Boolean(ambiente[v]?.trim()))
}

/** Provedores (ids do registro) cujas variáveis de chave estão entre as configuradas. */
export function provedoresConfigurados(variaveis: Set<string>): string[] {
  return Object.keys(registro()).filter((id) => variaveisDoProvedor(id).some((v) => variaveis.has(v)))
}

const MAXIMO_DE_SUGESTOES = 1500

/** provedor/modelo de cada modelo do catálogo desses provedores, para o campo de papel sugerir enquanto se digita. */
export function modelosDosProvedores(ids: string[]): string[] {
  const saida: string[] = []
  for (const id of ids) for (const m of registro()[id]?.models ?? []) if (saida.length < MAXIMO_DE_SUGESTOES) saida.push(`${id}/${m}`)
  return saida
}
