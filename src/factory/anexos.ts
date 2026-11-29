// Anexos: o texto inteiro de uma mensagem grande demais para o contexto do agente. A mensagem chega ao modelo encurtada (uma prévia e um
// aviso), e o agente lê o resto, parte por parte, com a ferramenta lerAnexo. Assim a Factory se ajusta sozinha: nada é recusado, e a
// pessoa não precisa dividir nem colar de novo. O texto é guardado já com os segredos redigidos, ao lado do estado da Factory.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { redigirSegredos } from './guards.ts'
import { caminhoDoEstado } from './store.ts'

/** Cada parte cabe folgada no contexto do agente (~10 mil tokens). */
export const TAMANHO_DA_PARTE = 40_000
export const MAXIMO_DO_ANEXO = 2_000_000
const DIAS_GUARDADOS = 14
const ID = /^AN-[0-9a-f]{10}$/

const pasta = () => path.join(path.dirname(caminhoDoEstado()), 'anexos')

/** Divide em partes de ~TAMANHO_DA_PARTE, preferindo cortar numa quebra de linha. Determinística: o mesmo texto dá as mesmas partes. */
export function dividir(texto: string): string[] {
  const partes: string[] = []
  let ini = 0
  while (ini < texto.length) {
    let fim = Math.min(ini + TAMANHO_DA_PARTE, texto.length)
    if (fim < texto.length) {
      const quebra = texto.lastIndexOf('\n', fim - 1)
      if (quebra > ini + TAMANHO_DA_PARTE * 0.8) fim = quebra + 1
    }
    partes.push(texto.slice(ini, fim))
    ini = fim
  }
  return partes.length ? partes : ['']
}

export type AnexoGuardado = { id: string; partes: number; caracteres: number; cortado: boolean }

/** Guarda o texto (sem segredos). O mesmo texto vira sempre o mesmo id, e anexos de mais de 14 dias são apagados. */
export function guardarAnexo(texto: string, agora: Date = new Date()): AnexoGuardado {
  const limpo = redigirSegredos(texto)
  const cortado = limpo.length > MAXIMO_DO_ANEXO
  const guardado = cortado ? limpo.slice(0, MAXIMO_DO_ANEXO) : limpo
  const id = `AN-${createHash('sha1').update(guardado).digest('hex').slice(0, 10)}`
  const dir = pasta()
  fs.mkdirSync(dir, { recursive: true })
  const arquivo = path.join(dir, `${id}.txt`)
  if (!fs.existsSync(arquivo)) fs.writeFileSync(arquivo, guardado, { encoding: 'utf8', mode: 0o600 })
  const corte = agora.getTime() - DIAS_GUARDADOS * 86_400_000
  for (const nome of fs.readdirSync(dir)) {
    if (!/^AN-[0-9a-f]{10}\.txt$/.test(nome) || nome === `${id}.txt`) continue
    try {
      if (fs.statSync(path.join(dir, nome)).mtimeMs < corte) fs.rmSync(path.join(dir, nome))
    } catch {}
  }
  return { id, partes: dividir(guardado).length, caracteres: guardado.length, cortado }
}

export type ParteDoAnexo = { ok: true; id: string; parte: number; partes: number; texto: string } | { ok: false; erro: string }

export function lerParteDoAnexo(id: string, parte: number): ParteDoAnexo {
  if (!ID.test(id)) return { ok: false, erro: 'O id de um anexo tem a forma AN- e dez caracteres (o aviso na mensagem traz o id).' }
  let texto: string
  try {
    texto = fs.readFileSync(path.join(pasta(), `${id}.txt`), 'utf8')
  } catch {
    return { ok: false, erro: `Não achei o anexo ${id} (anexos de mais de ${DIAS_GUARDADOS} dias são apagados). Peça à pessoa para enviar o texto de novo.` }
  }
  const partes = dividir(texto)
  if (!Number.isInteger(parte) || parte < 1 || parte > partes.length) return { ok: false, erro: `O anexo ${id} tem ${partes.length} parte(s): peça de 1 a ${partes.length}.` }
  return { ok: true, id, parte, partes: partes.length, texto: partes[parte - 1]! }
}
