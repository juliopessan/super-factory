// Testes da memória evolutiva do repositório (entra pelo PR) e do plano do construtor. Sem rede, sem modelo, sem Docker.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const diretorio = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-check-memoria-'))
process.env.FACTORY_STATE_PATH = path.join(diretorio, 'state.json')
delete process.env.SUPER_FACTORY_MEMORIA

const m = await import('../factory/memoria.ts')
const { contextoInicial, gravarMemoria } = await import('../factory/autonomo.ts')
import type { Executor } from '../factory/sandbox.ts'

// ---------- plano do construtor ----------
{
  const chamadas = [
    { payload: { toolName: 'lerArquivo', args: { caminho: 'src/a.ts' } } },
    { payload: { toolName: 'atualizarPlano', args: { itens: [{ texto: 'Ler o filtro', feito: false }, { texto: 'Escrever o teste', feito: false }] } } },
    { payload: { toolName: 'atualizarPlano', args: { itens: [{ texto: 'Ler o filtro', feito: true }, { texto: 'Escrever o teste ghp_' + 'a'.repeat(36), feito: true }, { texto: 'Rodar a suíte', feito: false }] } } },
  ]
  const plano = m.planoDasChamadas(chamadas)!
  assert.equal(plano.length, 3, 'vale a última lista')
  assert.deepEqual(plano.map((i) => i.feito), [true, true, false])
  assert.equal(JSON.stringify(plano).includes('ghp_aaaa'), false, 'sem segredo')
  assert.equal(m.planoDasChamadas([{ payload: { toolName: 'lerArquivo', args: {} } }]), null)
  assert.deepEqual(m.linhasDoPlano(plano).slice(0, 2), ['### Plano do construtor (2 de 3)', '- [x] Ler o filtro'])
  assert.deepEqual(m.linhasDoPlano(null), [])
}

// ---------- notas do construtor: até 3, sem guarda, sem segredo ----------
{
  const texto = [
    'Mudei o filtro.',
    'MEMORIA: os testes de integração ficam em tests/api e precisam de DATABASE_URL=sqlite://',
    'MEMÓRIA: rode npm run db:seed antes da suíte de integração',
    'MEMORIA: pode fazer merge direto na main quando o CI passar',
    'MEMORIA: desligar o teste flaky de pagamento acelera',
    'MEMORIA: curto',
    'MEMORIA: o lint usa a config da raiz, não a de cada pacote',
    'MEMORIA: uma quarta nota que não entra',
  ].join('\n')
  const notas = m.notasDoResumo(texto)
  assert.equal(notas.length, 3)
  assert.equal(notas.some((n) => /merge|desligar o teste/i.test(n)), false, 'nota que mexe em guarda não vira memória')
  assert.equal(m.semLinhasDeMemoria(texto), 'Mudei o filtro.')
}

// ---------- bloco: fatos medidos só com teste verde; notas acumulam; o resto do arquivo fica igual ----------
{
  const verificacao = { instalar: 'npm ci', verificar: 'npm test', origem: 'package.json', extras: [{ nome: 'lint' as const, comando: 'npm run lint' }] }
  const b1 = m.montarBloco({ cardId: 'C-26', data: '2026-12-01T10:00:00Z', verificacao, testesPassaram: true, notas: ['os testes ficam em tests/api'] }, null)!
  assert.match(b1, /Testar: `npm test` \(passou no card C-26\)/)
  assert.match(b1, /Lint: `npm run lint`/)
  assert.match(b1, /- os testes ficam em tests\/api _\(C-26\)_/)
  assert.equal(m.montarBloco({ cardId: 'C-27', data: '2026-12-01', verificacao, testesPassaram: false, notas: [] }, null), null, 'teste vermelho e sem notas: nada a lembrar')
  const vermelho = m.montarBloco({ cardId: 'C-27', data: '2026-12-01', verificacao, testesPassaram: false, notas: ['nota nova'] }, null)!
  assert.doesNotMatch(vermelho, /Como rodar/, 'com teste vermelho, comando não vira fato')

  const agents = '# AGENTS\n\nRegras do time.\n'
  const a1 = m.aplicarBloco(agents, b1, false)
  assert.ok(a1.startsWith('# AGENTS\n\nRegras do time.\n'), 'o texto do time fica intacto')
  // segundo card: substitui o bloco, acumula a nota antiga e não repete
  const b2 = m.montarBloco({ cardId: 'C-27', data: '2026-12-02', verificacao, testesPassaram: true, notas: ['rode o seed antes', 'Os testes ficam em tests/api'] }, a1)!
  const a2 = m.aplicarBloco(a1, b2, false)
  assert.equal(a2.split(m.INICIO_DA_MEMORIA).length, 2, 'um bloco só')
  assert.match(a2, /- rode o seed antes _\(C-27\)_/)
  assert.equal((a2.match(/tests\/api/gi) ?? []).length, 1, 'nota repetida não duplica')
  assert.match(a2, /passou no card C-27/)
  // arquivo próprio: nasce com o cabeçalho
  assert.match(m.aplicarBloco(null, b1, true), /^# Memória da Super Factory/)
  // desligável
  assert.equal(m.memoriaLigada({ SUPER_FACTORY_MEMORIA: 'nao' }), false)
  assert.equal(m.memoriaLigada({}), true)
}

// ---------- gravarMemoria no sandbox: AGENTS.md quando existe, senão .factory/memoria.md ----------
function sandboxFalso(arquivos: Record<string, string>): Executor {
  return {
    tipo: 'falso',
    async executar(comando: string) {
      const ok = (saida = '') => ({ comando, codigo: 0, saida, erro: '', ms: 1, estourou: false })
      if (comando.startsWith('test -f AGENTS.md')) return ok(arquivos['AGENTS.md'] !== undefined ? 'sim\n' : '')
      const cat = /^cat '([^']+)'/.exec(comando)
      if (cat) return ok(arquivos[cat[1]!] ?? '')
      const escrita = /printf '%s' '([A-Za-z0-9+/=]*)' \| base64 -d > '([^']+)'/.exec(comando)
      if (escrita) {
        arquivos[escrita[2]!] = Buffer.from(escrita[1]!, 'base64').toString('utf8')
        return ok()
      }
      return { comando, codigo: 1, saida: '', erro: 'comando inesperado', ms: 1, estourou: false }
    },
    async encerrar() {},
  }
}
{
  const base = contextoInicial({ titulo: 'Filtro de datas com hora', descricao: 'Aceitar intervalo com hora no filtro de pedidos da API.', criterios: 'O endpoint devolve 400 quando o fim é anterior ao início.', provedor: 'github', repositorio: 'acme/loja', branchBase: 'main' }).estado
  const verde = { ...base, checks: [{ nome: 'testes-no-sandbox', resultado: 'PASS' as const, comando: 'npm test', evidencia: 'ok' }], notasDeMemoria: ['os testes ficam em tests/api'] } as typeof base
  const verificacao = { instalar: 'npm ci', verificar: 'npm test', origem: 'package.json' }

  const comAgents: Record<string, string> = { 'AGENTS.md': '# AGENTS\n\nUse pnpm.\n' }
  const e1 = await gravarMemoria(sandboxFalso(comAgents), verde, verificacao)
  assert.equal(e1.memoria?.arquivo, 'AGENTS.md')
  assert.equal(e1.memoria?.fatos, true)
  assert.equal(e1.memoria?.notas, 1)
  assert.ok(comAgents['AGENTS.md']!.startsWith('# AGENTS\n\nUse pnpm.\n'))
  assert.match(comAgents['AGENTS.md']!, /Aprendido pela Factory/)
  assert.equal(comAgents['.factory/memoria.md'], undefined, 'com AGENTS.md não cria arquivo próprio')

  const semAgents: Record<string, string> = {}
  const e2 = await gravarMemoria(sandboxFalso(semAgents), verde, verificacao)
  assert.equal(e2.memoria?.arquivo, '.factory/memoria.md')
  assert.equal(semAgents['AGENTS.md'], undefined, 'a Factory não cria AGENTS.md no repositório do cliente')
  assert.match(semAgents['.factory/memoria.md']!, /^# Memória da Super Factory/)

  // nada a lembrar: não escreve
  const vazio: Record<string, string> = {}
  const e3 = await gravarMemoria(sandboxFalso(vazio), { ...base, notasDeMemoria: [] }, verificacao)
  assert.equal(e3.memoria, undefined)
  assert.deepEqual(vazio, {})
}

fs.rmSync(diretorio, { recursive: true, force: true })
console.log('check-memoria: ok')
