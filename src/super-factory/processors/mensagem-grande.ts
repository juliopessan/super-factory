// Ajusta, sem recusar, a mensagem que sozinha não cabe no limite de contexto do agente. Sem isto, o limitador de tokens descarta a
// mensagem e o Studio mostra só "Content Blocked: No messages fit within the remaining token budget". Aqui a mensagem chega ao modelo
// ENCURTADA (uma prévia e um aviso), o texto inteiro vai para um anexo e o agente lê o resto com lerAnexo, parte por parte.
// A estimativa usa 1 token a cada 4 caracteres (a mais otimista): só ajusta quando a mensagem não caberia mesmo assim. O que passar
// raspando continua com o limitador, que usa o contador de verdade.

import type { MastraDBMessage } from '@mastra/core/memory'
import type { ProcessInputArgs, Processor } from '@mastra/core/processors'

import { guardarAnexo } from '../../factory/anexos.ts'

export const LIMITE_PADRAO_DE_CONTEXTO = 32_000
/** O que as instruções do agente consomem do limite (medido: ~3,5 mil tokens no Chief), com folga para elas crescerem. */
export const RESERVA_DAS_INSTRUCOES = 4_500

/** SUPER_FACTORY_LIMITE_CONTEXTO: tokens por chamada ao modelo (8 mil a 200 mil). Fora disso, vale o padrão. */
export function limiteDeContexto(env: Record<string, string | undefined> = process.env): number {
  const bruto = env.SUPER_FACTORY_LIMITE_CONTEXTO?.trim()
  if (!bruto) return LIMITE_PADRAO_DE_CONTEXTO
  const n = Number(bruto)
  return Number.isInteger(n) && n >= 8_000 && n <= 200_000 ? n : LIMITE_PADRAO_DE_CONTEXTO
}

export const estimarTokens = (texto: string) => Math.ceil(texto.length / 4)

function textoDaMensagem(message: MastraDBMessage): string {
  const dosPartes = (message.content.parts ?? [])
    .map((part) => (part.type === 'text' && 'text' in part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
  if (dosPartes.trim()) return dosPartes
  return typeof message.content.content === 'string' ? message.content.content : ''
}

/** A prévia que fica na mensagem: o começo do texto, o bastante para o agente entender do que se trata. */
export const PREVIA_EM_CARACTERES = 16_000

export function avisoDeMensagemEncurtada(tokens: number, orcamento: number, id: string, partes: number, cortado: boolean): string {
  const n = (v: number) => v.toLocaleString('pt-BR')
  return `\n\n[Mensagem encurtada pela Factory: tinha cerca de ${n(tokens)} tokens e o limite por mensagem é ${n(orcamento)}. O texto completo (${partes} parte${partes === 1 ? '' : 's'}${cortado ? ', cortado em 2 MB' : ''}) está no anexo ${id}: leia com lerAnexo (parte 1 a ${partes}) antes de responder, e não peça para a pessoa colar de novo.]`
}

function comTexto(message: MastraDBMessage, texto: string): MastraDBMessage {
  const partes = message.content.parts ?? []
  const semTexto = partes.filter((p) => p.type !== 'text')
  return { ...message, content: { ...message.content, content: texto, parts: [{ type: 'text', text: texto } as never, ...semTexto] } }
}

export class AjustarMensagemGrande implements Processor {
  readonly id = 'ajustar-mensagem-grande'
  readonly name = 'Ajustar mensagem grande'
  readonly description = 'Encurta a mensagem que sozinha passa do limite de contexto e guarda o texto inteiro num anexo que o agente lê em partes.'
  // Sem "parameter properties": o Node em modo strip-only (npm run check) não as aceita.
  private limite: number
  private reserva: number

  constructor(limite: number = limiteDeContexto(), reserva: number = RESERVA_DAS_INSTRUCOES) {
    this.limite = limite
    this.reserva = reserva
  }

  async processInput({ messages }: ProcessInputArgs): Promise<MastraDBMessage[]> {
    let indice = -1
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === 'user') { indice = i; break }
    if (indice < 0) return messages
    const original = messages[indice]!
    const texto = textoDaMensagem(original)
    const tokens = estimarTokens(texto)
    const orcamento = this.limite - this.reserva
    if (tokens <= orcamento) return messages
    const anexo = guardarAnexo(texto)
    const ajustada = comTexto(original, `${texto.slice(0, PREVIA_EM_CARACTERES)}${avisoDeMensagemEncurtada(tokens, orcamento, anexo.id, anexo.partes, anexo.cortado)}`)
    return messages.map((m, i) => (i === indice ? ajustada : m))
  }
}
