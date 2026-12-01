// Agendador da esteira contínua: um relógio dentro do servidor que roda um ciclo a cada SUPER_FACTORY_ESTEIRA_MIN minutos.
// Desligada, cada tique só confere o estado e volta (não gasta nada). O relógio não segura o processo aberto (unref).

import { esteiraLigada, lerConfigDaEsteira } from '../factory/esteira.ts'
import { rodarCicloDaEsteira } from './tools/factory.ts'

let relogio: ReturnType<typeof setInterval> | null = null

export function iniciarEsteira(mastra: unknown): void {
  if (relogio || process.env.SUPER_FACTORY_ESTEIRA_RELOGIO === 'nao') return
  const { intervaloMin } = lerConfigDaEsteira()
  relogio = setInterval(() => {
    if (!esteiraLigada()) return
    rodarCicloDaEsteira(mastra)
      .then((r) => {
        if (r && (r.disparos.length || r.devolvidos.length || r.vencidos)) console.log(`[esteira] ${r.nota}`)
      })
      .catch((erro) => console.warn(`[esteira] o ciclo falhou: ${erro instanceof Error ? erro.message.slice(0, 200) : 'erro desconhecido'}`))
  }, intervaloMin * 60_000)
  relogio.unref?.()
}
