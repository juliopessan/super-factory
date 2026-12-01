// Memória evolutiva do repositório e plano do construtor.
//
// Memória: o que a Factory aprendeu num card vira texto no próprio repositório do cliente, DENTRO do PR do card,
// e uma pessoa aprova junto com o código, no merge (o único ponto humano da esteira). Nada é gravado fora do PR.
// - Fatos MEDIDOS pelo sandbox (como instalar, como testar, lint/typecheck/build, subpasta): reescritos a cada card.
// - Notas do construtor (linhas "MEMORIA: ..."): relatadas, não medidas; acumulam (as mais novas primeiro, até 12).
//   Nota que mexe em guarda (merge, aprovação, deploy, push, segredo, teste) é descartada: memória não muda regra de segurança.
// - Onde: num bloco marcado do AGENTS.md, se o repositório já tem um; senão em .factory/memoria.md (a Factory não cria
//   AGENTS.md no repositório do cliente). Fora do bloco, nada do arquivo é tocado. O construtor lê os dois no card seguinte.
//
// Plano: a lista de tarefas que o construtor escreve e marca enquanto trabalha (ferramenta atualizarPlano), como no
// Claude Code. Aparece no card e no PR: quem revisa vê o que ele se propôs a fazer e o que ficou por fazer.

import { redigirSegredos } from './guards.ts'
import { tocaEmGuarda } from './licoes.ts'
import type { Verificacao } from './verificacao.ts'

export const INICIO_DA_MEMORIA = '<!-- factory:memoria:inicio -->'
export const FIM_DA_MEMORIA = '<!-- factory:memoria:fim -->'
export const ARQUIVO_PROPRIO = '.factory/memoria.md'
const MAXIMO_DE_NOTAS = 12
const MAXIMO_DE_ITENS = 20

export type ItemDoPlano = { texto: string; feito: boolean }

function limpar(texto: string, max: number): string {
  return redigirSegredos(texto).replace(/\s+/g, ' ').replace(/`{3,}/g, '').trim().slice(0, max)
}

/** O último plano que o construtor gravou com atualizarPlano (a lista inteira é reescrita a cada chamada). */
export function planoDasChamadas(chamadas: Array<{ payload?: { toolName?: string; args?: unknown } }> | undefined): ItemDoPlano[] | null {
  let ultimo: ItemDoPlano[] | null = null
  for (const c of chamadas ?? []) {
    if (c.payload?.toolName !== 'atualizarPlano') continue
    const itens = (c.payload.args as { itens?: unknown } | undefined)?.itens
    if (!Array.isArray(itens)) continue
    ultimo = itens
      .filter((i): i is { texto: string; feito?: boolean } => Boolean(i) && typeof (i as { texto?: unknown }).texto === 'string')
      .map((i) => ({ texto: limpar(i.texto, 200), feito: i.feito === true }))
      .filter((i) => i.texto)
      .slice(0, MAXIMO_DE_ITENS)
  }
  return ultimo
}

/** Linhas "MEMORIA: ..." do resumo do construtor: até 3 por card, sem segredo e sem tocar em guarda. */
export function notasDoResumo(texto: string): string[] {
  const notas: string[] = []
  for (const linha of texto.split('\n')) {
    const m = /^\s*[-*]?\s*MEM[OÓ]RIA\s*[:=-]\s*(.+?)\s*$/i.exec(linha)
    if (!m) continue
    const nota = limpar(m[1]!, 200)
    if (nota.length < 8 || tocaEmGuarda(nota) || notas.includes(nota)) continue
    notas.push(nota)
    if (notas.length >= 3) break
  }
  return notas
}

/** Tira as linhas de MEMORIA do resumo que vai para o card (elas viram memória, não resumo). */
export function semLinhasDeMemoria(texto: string): string {
  return texto.replace(/^\s*[-*]?\s*MEM[OÓ]RIA\s*[:=-].*$/gim, '').trim()
}

export type FatosDaMemoria = {
  cardId: string
  data: string
  verificacao: Verificacao | null
  /** O teste do repositório passou neste card? Só fato medido em execução verde vira memória. */
  testesPassaram: boolean
  notas: string[]
}

/** Notas que já estavam no bloco (para acumular entre cards). */
export function notasDoBloco(conteudo: string | null): string[] {
  const bloco = blocoAtual(conteudo)
  if (!bloco) return []
  const notas: string[] = []
  let dentro = false
  for (const linha of bloco.split('\n')) {
    if (/^### Notas/.test(linha)) { dentro = true; continue }
    if (/^#{2,3} /.test(linha)) dentro = false
    const m = dentro ? /^- (.+?)(?: _\(C-\d+\)_)?$/.exec(linha.trim()) : null
    if (m) notas.push(linha.trim().slice(2))
  }
  return notas
}

function blocoAtual(conteudo: string | null): string | null {
  if (!conteudo) return null
  const i = conteudo.indexOf(INICIO_DA_MEMORIA)
  const j = conteudo.indexOf(FIM_DA_MEMORIA)
  return i >= 0 && j > i ? conteudo.slice(i + INICIO_DA_MEMORIA.length, j) : null
}

/** O bloco de memória para este card, juntando as notas antigas (sem repetir) às novas. Null quando não há nada medido nem notas. */
export function montarBloco(f: FatosDaMemoria, conteudoAtual: string | null): string | null {
  const v = f.testesPassaram ? f.verificacao : null
  const fatos = [
    v?.pasta ? `- Projeto na subpasta \`${v.pasta}\` (os comandos abaixo já entram nela).` : '',
    v?.instalar ? `- Instalar: \`${limpar(v.instalar, 200)}\`` : '',
    v?.verificar ? `- Testar: \`${limpar(v.verificar, 200)}\` (passou no card ${f.cardId})` : '',
    ...(v?.extras ?? []).map((e) => `- ${e.nome === 'lint' ? 'Lint' : e.nome === 'typecheck' ? 'Typecheck' : 'Build'}: \`${limpar(e.comando, 200)}\``),
  ].filter(Boolean)
  const antigas = notasDoBloco(conteudoAtual)
  const novas = f.notas.map((n) => `${n} _(${f.cardId})_`)
  const chave = (n: string) => n.replace(/ _\(C-\d+\)_$/, '').toLowerCase()
  const notas = [...novas, ...antigas].filter((n, i, todas) => todas.findIndex((m) => chave(m) === chave(n)) === i).slice(0, MAXIMO_DE_NOTAS)
  if (fatos.length === 0 && notas.length === 0) return null
  return [
    INICIO_DA_MEMORIA,
    '## Aprendido pela Factory',
    '',
    `_Atualizado pela Super Factory no card ${f.cardId} (${f.data.slice(0, 10)}). Os fatos foram medidos no sandbox; as notas foram relatadas pelo agente e não medidas. Revise no PR: o que você mesclar passa a guiar os próximos cards. A Factory só reescreve este bloco; edite à vontade fora dele._`,
    '',
    ...(fatos.length ? ['### Como rodar', ...fatos, ''] : []),
    ...(notas.length ? ['### Notas', ...notas.map((n) => `- ${n}`), ''] : []),
    FIM_DA_MEMORIA,
  ].join('\n')
}

/** Põe o bloco no arquivo: substitui o bloco anterior, ou acrescenta no fim. O resto do arquivo fica igual. */
export function aplicarBloco(conteudoAtual: string | null, bloco: string, novoArquivo: boolean): string {
  const atual = conteudoAtual ?? ''
  const i = atual.indexOf(INICIO_DA_MEMORIA)
  const j = atual.indexOf(FIM_DA_MEMORIA)
  if (i >= 0 && j > i) return `${atual.slice(0, i)}${bloco}${atual.slice(j + FIM_DA_MEMORIA.length)}`
  if (!atual.trim()) return novoArquivo ? `# Memória da Super Factory\n\nEste arquivo guarda o que a Factory aprendeu trabalhando neste repositório. Ele entra pelos pull requests dela: só vale o que uma pessoa mesclou.\n\n${bloco}\n` : `${bloco}\n`
  return `${atual.replace(/\s*$/, '')}\n\n${bloco}\n`
}

export function memoriaLigada(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(nao|não|0|false|desligada)$/i.test(env.SUPER_FACTORY_MEMORIA?.trim() ?? '')
}

/** Linhas do plano para o corpo do PR e para o card. */
export function linhasDoPlano(plano: ItemDoPlano[] | null | undefined): string[] {
  if (!plano?.length) return []
  const feitos = plano.filter((i) => i.feito).length
  return [`### Plano do construtor (${feitos} de ${plano.length})`, ...plano.map((i) => `- [${i.feito ? 'x' : ' '}] ${i.texto}`), '']
}
