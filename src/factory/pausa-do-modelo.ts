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

// Frases das respostas de erro dos provedores. Só frases de API, nunca um número solto: uma saída de testes com "429" não pausa nada.
const GASTO = /usage limits?|regain access|credit balance is too low|insufficient[_ ]quota|exceeded your current quota|quota exceeded|insufficient (?:balance|credits)|billing|spend(?:ing)? limit|payment required|RESOURCE_EXHAUSTED|limite de uso/i
const RITMO = /rate[_ ]limit|too many requests|requests per (?:minute|day)|tokens per minute/i
const SOBRECARGA = /overloaded(?:_error)?|server is overloaded|temporarily unavailable due to high (?:demand|load)/i

export function ehLimiteDoModelo(motivo: string | null | undefined): boolean {
  const t = motivo ?? ''
  return t.startsWith(PREFIXO_DA_PAUSA) || GASTO.test(t) || RITMO.test(t) || SOBRECARGA.test(t)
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
  // "retry after 20 seconds", "try again in 1m30s", "Retry-After: 45"
  const depois = motivo.match(/(?:retry[- ]after|try again in|tente de novo em)\s*:?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|segundos?|m|mins?|minutes?|minutos?|h|hours?|horas?)?/i)
  if (depois) {
    const n = Number(depois[1])
    const u = (depois[2] ?? 's').toLowerCase()
    const ms = u.startsWith('ms') || u.startsWith('milli') ? n : u.startsWith('h') ? n * 3_600_000 : u.startsWith('m') && !u.startsWith('ms') ? n * 60_000 : n * 1000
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
 * Nunca olhe a saída dos testes aqui: só o erro da chamada decide.
 */
export function pararPorErro(estado: Estado, mensagem: string, ensaio: boolean, agora: Date = new Date()): Estado {
  if (ensaio || !ehLimiteDoModelo(mensagem)) return parar(estado, mensagem)
  const { motivo } = registrarLimiteDoModelo(mensagem, agora)
  return paraReady(parar(estado, motivo))
}

/** Parado sem culpa do card: volta para ready, para a próxima onda o pegar depois da pausa. */
export function paraReady(estado: Estado): Estado {
  return { ...estado, card: { ...estado.card, coluna: 'ready' } }
}
