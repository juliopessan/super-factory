// Testes do suporte a uv no sandbox e do orçamento de PR sem lockfiles. Sem rede, sem modelo, sem Docker.
// Caso real que motivou: no FDE OS, o PR do C-26 tinha 5.611 linhas, 5.435 delas no package-lock.json, e o sandbox
// marcou os critérios como FAIL porque o "npm test" chamava "uv run … pytest" e a imagem não tinha uv.

import assert from 'node:assert/strict'

import type { Executor } from '../factory/sandbox.ts'

const pre = await import('../factory/preflight.ts')
const { scriptsChamamUv } = await import('../super-factory/preflight.ts')
const { descobrirVerificacao } = await import('../factory/autonomo.ts')
const orc = await import('../factory/orcamento.ts')

// ---------- preflight: projeto com uv exige uv na imagem ----------
{
  assert.ok(pre.FERRAMENTAS.includes('uv'), 'o sandbox é inspecionado também para o uv')
  const fde = '{"scripts":{"dev":"next dev","build":"next build","lint":"next lint","test":"uv run --directory ../engine pytest"}}'
  assert.equal(scriptsChamamUv(fde), true, 'script do package.json que chama uv run')
  assert.equal(scriptsChamamUv('{"scripts":{"test":"vitest","lint":"eslint ."}}'), false)
  assert.equal(scriptsChamamUv('{"scripts":{"x":"echo fluv run"}}'), false, 'só a palavra uv, não um pedaço dela')
  assert.equal(scriptsChamamUv('isto não é json'), false)

  const exige = pre.exigenciasDosArquivos(['package.json'], true)
  assert.ok(exige.some((e) => e.pilha === 'uv' && e.precisa.includes('uv')))
  assert.equal(pre.exigenciasDosArquivos(['package.json'], false).some((e) => e.pilha === 'uv'), false, 'sem uv no projeto, não exige')

  // uv.lock na pasta do projeto: o pip não entra no caminho, então uma imagem com Python e uv, sem pip, não fica BLOCKED
  const comLock = pre.exigenciasDosArquivos(['pyproject.toml', 'uv.lock'], true)
  assert.deepEqual(comLock.find((e) => e.pilha === 'Python')?.precisa, ['python3'])
  assert.deepEqual(pre.exigenciasDosArquivos(['pyproject.toml'], false).find((e) => e.pilha === 'Python')?.precisa, ['python3', 'pip'], 'sem uv.lock, o pip continua exigido')
  assert.deepEqual(pre.bloqueiosDoSandbox({ git: true, node: false, npm: false, python3: true, pip: false, uv: true, go: false, dotnet: false }, comLock, 'img'), [])

  const semUv = { git: true, node: true, npm: true, python3: true, pip: true, uv: false, go: false, dotnet: false }
  const motivos = pre.bloqueiosDoSandbox(semUv, exige, 'super-factory-sandbox:latest')
  assert.equal(motivos.length, 1)
  assert.match(motivos[0]!, /uv.*construir-sandbox\.sh/)

  // ponta a ponta do preflight: projeto do FDE OS numa imagem sem uv dá BLOCKED antes de gastar a execução
  const card = { repositorio: 'juliopessan/FDE-OS', branchBase: 'main', provedor: 'github' as const }
  const deps = (uv: boolean) => ({
    imagem: 'super-factory-sandbox:latest',
    ferramentas: async () => ({ ...semUv, uv }),
    arquivosDaRaiz: async () => null,
    projeto: async () => ({ arquivos: ['package.json', 'package-lock.json'], pasta: 'platform', pythonMinimo: null, usaUv: true }),
  })
  const bloqueado = await pre.preValidarSandbox(card, deps(false))
  assert.equal(bloqueado.resultado, 'BLOCKED')
  assert.match(bloqueado.motivos.join(' '), /uv/)
  assert.equal((await pre.preValidarSandbox(card, deps(true))).resultado, 'PASS', 'com uv na imagem, passa')
}

// ---------- detecção no sandbox: uv.lock vira uv sync / uv run ----------
function sandboxFalso(arquivos: string[], conteudo: Record<string, string>): Executor {
  return {
    tipo: 'falso',
    async executar(comando: string) {
      const ok = (saida = '') => ({ comando, codigo: 0, saida, erro: '', ms: 1, estourou: false })
      if (/^ls -1a$/.test(comando)) return ok(['.', '..', ...arquivos].join('\n'))
      if (/grep -qiE 'pytest'/.test(comando)) return ok(/pytest/.test(conteudo['pyproject.toml'] ?? '') ? 'pytest\n' : '')
      if (/grep -qiE 'ruff'/.test(comando)) return ok(/ruff/.test(conteudo['pyproject.toml'] ?? '') ? 'ruff\n' : '')
      if (/^awk .*project\.optional-dependencies/.test(comando)) return ok(/\[project\.optional-dependencies\]\s*\ndev\s*=/.test(conteudo['pyproject.toml'] ?? '') ? 'sim\n' : '')
      return ok()
    },
    async encerrar() {},
  }
}
{
  const comPytest = await descobrirVerificacao(sandboxFalso(['pyproject.toml', 'uv.lock'], { 'pyproject.toml': '[dependency-groups]\ndev = ["pytest", "ruff"]' }))
  assert.equal(comPytest.instalar, 'uv sync --locked')
  assert.equal(comPytest.verificar, 'uv run --locked pytest -q')
  assert.match(comPytest.origem, /uv, pytest/)
  assert.deepEqual(comPytest.extras?.map((e) => e.comando), ['uv run --locked ruff check'])
  const semPytest = await descobrirVerificacao(sandboxFalso(['pyproject.toml', 'uv.lock'], { 'pyproject.toml': '[project]\nname = "x"' }))
  assert.equal(semPytest.verificar, 'uv run --locked python -m unittest discover')
  // pytest e ruff no extra [project.optional-dependencies].dev: o uv sync não instala extra sem --extra dev
  const extra = await descobrirVerificacao(sandboxFalso(['pyproject.toml', 'uv.lock'], { 'pyproject.toml': '[project]\nname = "x"\n[project.optional-dependencies]\ndev = ["pytest", "ruff"]' }))
  assert.equal(extra.instalar, 'uv sync --locked --extra dev')
  assert.equal(extra.verificar, 'uv run --locked --extra dev pytest -q')
  assert.deepEqual(extra.extras?.map((e) => e.comando), ['uv run --locked --extra dev ruff check'])
  // sem uv.lock, segue o caminho do pip, como antes
  const pip = await descobrirVerificacao(sandboxFalso(['pyproject.toml'], { 'pyproject.toml': '[project]\nname = "x"' }))
  assert.match(pip.instalar ?? '', /^pip install/)
}

// ---------- orçamento de PR: lockfile não conta ----------
{
  // os números do PR #4 do FDE OS
  const fde = orc.lerNumstat(['66\t0\t.github/workflows/ci.yml', '13\t0\tREADME.md', '80\t0\tengine/tests/test_ci_workflow.py', '14\t0\tplatform/eslint.config.mjs', '4785\t650\tplatform/package-lock.json', '3\t0\tplatform/package.json'].join('\n'))
  const av = orc.avaliarOrcamento(fde, orc.ORCAMENTO_PADRAO)
  assert.equal(av.estourou, false, 'sem o lockfile, o PR tem 176 linhas: dentro do orçamento')
  assert.equal(av.linhas, 176)
  assert.deepEqual(orc.textoDoOrcamento(fde, orc.ORCAMENTO_PADRAO), [], 'nenhum aviso de PR grande')
  for (const lock of ['package-lock.json', 'a/pnpm-lock.yaml', 'yarn.lock', 'engine/uv.lock', 'poetry.lock', 'go.sum', 'Cargo.lock', 'bun.lockb']) assert.ok(orc.ehLockfile(lock), lock)
  for (const nao of ['package.json', 'pyproject.toml', 'locks.ts', 'docs/uv.lock.md']) assert.equal(orc.ehLockfile(nao), false, nao)
  // PR grande de verdade continua acusado, e o aviso diz que o lockfile ficou de fora
  const grande = orc.lerNumstat(['500\t0\tsrc/a.ts', '3000\t0\tpackage-lock.json'].join('\n'))
  const texto = orc.textoDoOrcamento(grande, orc.ORCAMENTO_PADRAO).join('\n')
  assert.match(texto, /500 linhas mudadas.*sem contar package-lock\.json, que é gerado/)
}

console.log('check-uv: ok')
