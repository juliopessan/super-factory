// Amarra a memória (threads e memória de trabalho) à pessoa logada.
// O Mastra usa o resourceId do contexto da requisição (chave reservada MASTRA_RESOURCE_ID_KEY) no lugar do que o
// navegador manda, recusa com 403 a conversa de outra pessoa e tira do corpo qualquer tentativa de injetar essa chave.
// Quem preenche a chave é o servidor, a partir da sessão do login da Factory: o cliente nunca escolhe de quem é a memória.
// Sem login (modo desligado, uma pessoa só) e para o token de serviço, nada muda.

import { MASTRA_RESOURCE_ID_KEY } from '@mastra/core/request-context'

import type { Usuario } from './auth.ts'

/** O identificador de memória de uma pessoa: estável, minúsculo e sem caracteres que mudem o sentido. */
export function recursoDaPessoa(login: string): string {
  return `pessoa:${login.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 40) || 'sem-nome'}`
}

type ComContexto = { get?: (chave: string) => unknown }
type ContextoDaRequisicao = { set: (chave: string, valor: unknown) => void }

/** Grava no contexto da requisição o resourceId da pessoa logada. Devolve o que gravou (ou null quando não se aplica). */
export function vincularPessoa(c: ComContexto, usuario: Usuario | null): string | null {
  if (!usuario || usuario.servico) return null
  const contexto = c.get?.('requestContext') as Partial<ContextoDaRequisicao> | undefined
  if (!contexto || typeof contexto.set !== 'function') return null
  const recurso = recursoDaPessoa(usuario.login)
  contexto.set(MASTRA_RESOURCE_ID_KEY, recurso)
  return recurso
}
