// Modo autônomo: do card ao pull request, sem gate até o merge.
// A Factory clona o repositório num container, implementa, roda os testes do próprio
// repositório e abre o PR. Merge e deploy continuam com uma pessoa.

import { ARQUIVO_PROPRIO, aplicarBloco, linhasDoPlano, memoriaLigada, montarBloco, type ItemDoPlano } from './memoria.ts'
import { limiteDoProvedor, registrarLimiteDoModelo } from './pausa-do-modelo.ts'
import { criarRascunhoAzure, type AzureDeps } from './azure.ts'
import { criarRascunhoGithub, type GithubDeps } from './github.ts'
import { comentarIssueGithub } from './github-escrita.ts'
import { chaveDaIssue } from './gatilhos.ts'
import { dividirAzure, dividirRepositorio, segmento, validarBranch, varrerSegredos } from './guards.ts'
import { especificar, iniciar, parar } from './pipeline.ts'
import { PASTA_DO_REPOSITORIO, type Execucao, type Executor } from './sandbox.ts'
import type { Card, Estado, PedidoBruto } from './schemas.ts'
import { auditarAcoes, extrasDoNode, lerConvencoes, rodarBaseline, rodarExtras, verificarVermelhoVerde, veredito, type AcaoDoConstrutor, type Verificacao } from './verificacao.ts'
import { lerEstado, persistir } from './store.ts'
import { escolherPasta, naPasta } from './projeto-pasta.ts'
import { fraquezasDaTentativa, melhorou, pontuarTentativa, type ConfigDeMelhoria, type Melhorador } from './melhoria.ts'
import { ErroDeTeto, mensagemDoTeto, restanteDeTokens, SEM_TETOS, type Tetos } from './custo.ts'
import type { ExtraDeVerificacao } from './verificacao.ts'
import { contagemDosCriterios, resultadoPorCriterio } from './criterios.ts'
import { auditarDiff, checkDosTestes } from './slop.ts'
import { lerNumstat, lerOrcamento, textoDoOrcamento } from './orcamento.ts'
import { atencaoDeProntidao, diagnosticarProntidao, gerarMapaDoRepositorio, prontidaoEmTexto, verificarAppNoNavegador, type MapaDoRepositorio } from './mapa.ts'

export type { Verificacao } from './verificacao.ts'

export type Credenciais = {
  githubToken?: string
  azureOrg?: string
  azurePat?: string
}

/** Quem escreve o código: o agente construtor de verdade, ou um roteiro nos testes. */
export type Implementador = (contexto: {
  estado: Estado
  executor: Executor
  verificacao: Verificacao
  tentativa: number
  falhaAnterior: Execucao | null
  /** O que o próprio repositório pede de quem contribui (AGENTS.md, CLAUDE.md, CONTRIBUTING). Texto do projeto, não ordem da Factory. */
  convencoes?: string | null
  /** Quanto o agente ainda pode gastar nesta tentativa (teto do card ou do dia, o menor). O implementador interrompe a geração ao chegar nele. */
  orcamento?: { tokens: number; nivel: 'card' | 'dia' } | null
  /** Melhoria pedida pelo Improver depois de avaliar a tentativa anterior: conserte só o que ela lista. */
  melhoria?: string | null
  /** Mapa do repositório (pastas, telas, rotas, entradas, testes), gerado do que foi clonado. */
  mapa?: string | null
}) => Promise<{ resumo: string; uso?: { entrada: number; saida: number }; acoes?: AcaoDoConstrutor[]; /** Qual teste o construtor diz que cobre cada critério (posição começando em 1). */ criterios?: Array<{ n: number; testes: string[] }>; /** Lista de tarefas que o construtor manteve (atualizarPlano). */ plano?: ItemDoPlano[] | null; /** Até 3 notas para a memória do repositório (linhas MEMORIA). */ notasDeMemoria?: string[] }>

export type DepsAutonomo = {
  criarExecutor: (cardId: string) => Promise<Executor>
  implementador: Implementador
  credenciais?: Credenciais
  github?: GithubDeps
  azure?: AzureDeps
  tentativas?: number
  /** Atualiza a memória do repositório (AGENTS.md ou .factory/memoria.md) dentro do PR. Padrão: liga (SUPER_FACTORY_MEMORIA=nao desliga). */
  memoria?: boolean
  /** Comenta na issue de origem quando o PR abre. O ensaio desliga: nada pode tocar um repositório de verdade. Padrão: liga. */
  comentarNaDemanda?: boolean
  /** Verificação completa: baseline antes da mudança, lint, typecheck e build como checks, e vermelho→verde em bug. Mais tempo por card; padrão: desligada aqui, ligada no ambiente real. */
  verificacaoCompleta?: boolean
  /** Abre o app no Chromium do sandbox antes e depois da mudança. Precisa da imagem construída com --com-browser. */
  navegador?: boolean
  /** Guarda o mapa do repositório (a Factory só reescreve quando o repositório mudou). */
  guardarMapa?: (repositorio: string, mapa: MapaDoRepositorio) => void
  /** Guarda a captura de tela do app e devolve onde ficou. */
  guardarCaptura?: (cardId: string, pngBase64: string) => string | null
  /** Teto de tamanho do PR (linhas e arquivos). Padrão: SUPER_FACTORY_PR_MAX_LINHAS / _ARQUIVOS, ou 400 linhas e 15 arquivos. */
  orcamentoDePr?: { linhas: number; arquivos: number }
  /** Teto de tokens por card e por dia. Sem isto, nada limita (ensaio e testes). */
  tetos?: Tetos
  /** Tokens já gastos hoje, por todos os cards, triagens e revisões. */
  gastoDoDia?: () => number
  /** Anota o gasto de uma tentativa, para o teto do dia e o painel de custo. */
  registrarGasto?: (origem: string, tokens: number) => void
  /** Melhoria recursiva (fraca): um Improver avalia a tentativa, o Worker refaz uma vez, e só fica o que pontua mais. Sem isto, desligada. */
  melhoria?: ConfigDeMelhoria | null
  melhorador?: Melhorador
}

const AUTOR = 'Super Factory <factory@super-factory.local>'

function agora(): string {
  return new Date().toISOString()
}

function anotarAuto(estado: Estado, estagio: Estado['estagio'], resumo: string, tipo: 'observed' | 'reported' = 'observed'): Estado {
  const sequencia = (estado.trilha.at(-1)?.sequencia ?? 0) + 1
  return {
    ...estado,
    estagio,
    atualizadoEm: agora(),
    trilha: [...estado.trilha, { sequencia, runId: estado.runId, em: agora(), estagio, tipo, resumo: resumo.slice(0, 500), ator: 'factory-autonoma' }],
  }
}

/** Branch de trabalho do card. Nunca main nem master. */
export function nomeDaBranch(estado: Estado): string {
  const slug = estado.card.titulo
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return validarBranch(`factory/${estado.card.id.toLowerCase()}-${slug || 'card'}`)
}

/** Clone do GitHub: a URL e o cabeçalho de autenticação (que vai só no env do comando). */
export function alvoDoCloneGithub(repositorio: string, token: string | undefined): { url: string; env: Record<string, string> } {
  const { owner, name } = dividirRepositorio(repositorio)
  const t = token?.trim()
  if (!t) throw new Error('Defina GITHUB_TOKEN para a Factory clonar e abrir o pull request.')
  return { url: `https://github.com/${owner}/${name}.git`, env: { FACTORY_GIT_AUTH: `Authorization: Basic ${Buffer.from(`x-access-token:${t}`).toString('base64')}` } }
}

/** URL de clone e o cabeçalho de autenticação, que vai só no env do comando. */
export function alvoDoClone(estado: Estado, credenciais: Credenciais): { url: string; env: Record<string, string> } {
  const { provedor, repositorio } = estado.card
  if (provedor === 'github') return alvoDoCloneGithub(repositorio, credenciais.githubToken)
  const { project, repository } = dividirAzure(repositorio)
  if (!repository) throw new Error('No Azure DevOps, informe projeto/repositorio para o modo autônomo.')
  const org = segmento(credenciais.azureOrg?.trim() ?? '', 'Organização')
  const pat = credenciais.azurePat?.trim()
  if (!pat) throw new Error('Defina AZURE_DEVOPS_PAT para a Factory clonar e abrir o pull request.')
  return {
    url: `https://dev.azure.com/${org}/${project}/_git/${repository}`,
    env: { FACTORY_GIT_AUTH: `Authorization: Basic ${Buffer.from(`:${pat}`).toString('base64')}` },
  }
}

/** O gerenciador de pacotes que descobrirVerificacao escolheu (npm, pnpm ou yarn). */
function gerenciadorDe(v: Verificacao): string {
  return /\((pnpm|yarn)\)/.exec(v.origem)?.[1] ?? 'npm'
}

/** Descobre como instalar e testar o projeto, só pelo que está no repositório. Sem manifesto na raiz, procura em UMA subpasta. */
export async function descobrirVerificacao(executor: Executor): Promise<Verificacao> {
  const raiz = (await executor.executar('ls -1a')).saida.split('\n').map((linha) => linha.trim())
  const ehManifesto = (nome: string) => MANIFESTOS.includes(nome) || /\.(sln|csproj)$/.test(nome)
  let pasta = ''
  let alternativas: string[] = []
  if (!raiz.some(ehManifesto)) {
    const achados = await executor.executar(`for d in */; do d="\${d%/}"; for m in ${MANIFESTOS.join(' ')}; do [ -f "$d/$m" ] && echo "$d/$m"; done; for f in "$d"/*.sln "$d"/*.csproj; do [ -f "$f" ] && echo "$f"; done; done 2>/dev/null; true`)
    const escolha = escolherPasta(achados.saida.split('\n'))
    if (escolha?.pasta) {
      pasta = escolha.pasta
      alternativas = escolha.alternativas
    }
  }
  const sh = (comando: string) => naPasta(comando, pasta)
  const arquivos = pasta ? (await executor.executar(sh('ls -1a'))).saida.split('\n').map((linha) => linha.trim()) : raiz
  const v = await detectarProjeto(executor, arquivos, sh)
  return pasta ? { ...v, pasta, origem: `${pasta}/ · ${v.origem}${alternativas.length ? ` (também há: ${alternativas.join(', ')})` : ''}` } : v
}

const MANIFESTOS = ['package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Makefile']

async function detectarProjeto(executor: Executor, arquivos: string[], sh: (comando: string) => string): Promise<Verificacao> {
  const tem = (nome: string) => arquivos.includes(nome)
  const comPasta = (extras: ExtraDeVerificacao[]): ExtraDeVerificacao[] => extras.map((e) => ({ ...e, comando: sh(e.comando) }))
  if (tem('package.json')) {
    const pacote = await executor.executar(sh('cat package.json'))
    let scripts: Record<string, string> = {}
    try {
      scripts = (JSON.parse(pacote.saida) as { scripts?: Record<string, string> }).scripts ?? {}
    } catch {}
    const gerenciador = tem('pnpm-lock.yaml') ? 'pnpm' : tem('yarn.lock') ? 'yarn' : 'npm'
    const instalar =
      gerenciador === 'pnpm'
        ? 'corepack enable && pnpm install --frozen-lockfile'
        : gerenciador === 'yarn'
          ? 'corepack enable && yarn install --frozen-lockfile'
          : tem('package-lock.json')
            ? 'npm ci'
            : 'npm install'
    const alvo = ['test', 'check'].find((nome) => scripts[nome] && !/no test specified/.test(scripts[nome] ?? ''))
    const verificar = alvo ? `${gerenciador} run ${alvo}` : null
    return { instalar: sh(instalar), verificar: verificar ? sh(verificar) : null, origem: `package.json (${gerenciador})`, extras: comPasta(extrasDoNode(scripts, gerenciador, verificar)) }
  }
  if (arquivos.some((nome) => /\.(sln|csproj)$/.test(nome))) return { instalar: sh('dotnet restore'), verificar: sh('dotnet test --no-restore'), origem: '.NET', extras: comPasta([{ nome: 'build', comando: 'dotnet build --no-restore' }]) }
  if (tem('go.mod')) return { instalar: sh('go mod download'), verificar: sh('go test ./...'), origem: 'go.mod', extras: comPasta([{ nome: 'lint', comando: 'go vet ./...' }, { nome: 'build', comando: 'go build ./...' }]) }
  if (tem('pyproject.toml') || tem('requirements.txt')) {
    // Com requirements.txt, instala o que o projeto lista (e o de teste, se houver). Só com pyproject, instala o projeto
    // com o extra "dev" quando ele existe: é onde costumam estar pytest e ruff.
    // uv.lock: o projeto é gerido pelo uv. Instala exatamente o que está travado e roda tudo pelo ambiente dele.
    if (tem('uv.lock')) {
      const sinaisUv = await executor.executar(sh("{ grep -qiE 'pytest' pyproject.toml uv.lock 2>/dev/null && echo pytest; } || true"))
      const ruffUv = await executor.executar(sh("{ grep -qiE 'ruff' pyproject.toml 2>/dev/null || [ -f ruff.toml ] || [ -f .ruff.toml ]; } && echo ruff || true"))
      // O uv sync instala o grupo [dependency-groups].dev sozinho, mas não o extra [project.optional-dependencies].dev:
      // quando pytest e ruff moram nesse extra, sem --extra dev eles não existem no ambiente.
      const extraDev = await executor.executar(sh("awk '/^\\[/{s=$0} s==\"[project.optional-dependencies]\" && /^dev[[:space:]]*=/{print \"sim\"; exit}' pyproject.toml 2>/dev/null || true"))
      const comExtra = extraDev.saida.includes('sim') ? ' --extra dev' : ''
      const extrasUv = ruffUv.saida.includes('ruff') ? comPasta([{ nome: 'lint', comando: `uv run --locked${comExtra} ruff check` }]) : undefined
      const pytestUv = sinaisUv.saida.includes('pytest')
      return { instalar: sh(`uv sync --locked${comExtra}`), verificar: sh(pytestUv ? `uv run --locked${comExtra} pytest -q` : `uv run --locked${comExtra} python -m unittest discover`), origem: `Python (uv, ${pytestUv ? 'pytest' : 'unittest'})`, ...(extrasUv ? { extras: extrasUv } : {}) }
    }
    let instalar: string
    if (tem('requirements.txt')) instalar = `pip install -r requirements.txt${['requirements-dev.txt', 'requirements-test.txt'].filter(tem).map((r) => ` -r ${r}`).join('')}`
    else {
      const dev = await executor.executar(sh("grep -qE '^dev[[:space:]]*=' pyproject.toml && echo sim || true"))
      instalar = dev.saida.includes('sim') ? "pip install -e '.[dev]'" : 'pip install -e .'
    }
    // pytest só quando o projeto o declara. Sem sinal, vale o unittest, que já vem com o Python.
    const sinais = await executor.executar(sh("{ grep -qiE 'pytest' requirements*.txt pyproject.toml setup.cfg tox.ini 2>/dev/null && echo pytest; ls pytest.ini conftest.py 2>/dev/null | head -1; } || true"))
    const usaPytest = sinais.saida.trim().length > 0
    const ruff = await executor.executar(sh("{ grep -qiE 'ruff' pyproject.toml requirements*.txt setup.cfg 2>/dev/null || [ -f ruff.toml ] || [ -f .ruff.toml ]; } && echo ruff || true"))
    const extras = ruff.saida.includes('ruff') ? comPasta([{ nome: 'lint', comando: 'ruff check' }]) : undefined
    return usaPytest
      ? { instalar: sh(instalar), verificar: sh('python -m pytest -q'), origem: 'Python (pytest)', ...(extras ? { extras } : {}) }
      : { instalar: sh(instalar), verificar: sh('python -m unittest discover'), origem: 'Python (unittest)', ...(extras ? { extras } : {}) }
  }
  if (tem('Makefile')) {
    const make = await executor.executar(sh("grep -E '^test:' Makefile || true"))
    return { instalar: null, verificar: make.saida.trim() ? sh('make test') : null, origem: 'Makefile' }
  }
  return { instalar: null, verificar: null, origem: 'nenhum comando de teste encontrado' }
}

/**
 * Falta de ferramenta no container (pip, python, ffmpeg…) é problema da imagem do sandbox, que é do operador, e não
 * do card nem do código. Diz isso e o que fazer, em vez de deixar só "command not found".
 */
export function dicaDoSandbox(execucao: Execucao): string | null {
  const texto = `${execucao.saida}\n${execucao.erro}`
  const versao = /requires a different Python: (\d+\.\d+[\d.]*) not in '([^']+)'/i.exec(texto)
  if (versao) {
    const pede = /(\d+\.\d+)/.exec(versao[2]!)?.[1] ?? versao[2]
    return `O projeto pede Python ${versao[2]} e o sandbox tem ${versao[1]}. Isso é do ambiente, não do card: construa a imagem com sudo bash /opt/super-factory/deploy/construir-sandbox.sh --python ${pede} e aponte SUPER_FACTORY_SANDBOX_IMAGE para ela.`
  }
  if (/externally-managed-environment/i.test(texto)) {
    return 'O Python da imagem do sandbox é gerenciado pelo sistema (PEP 668) e recusa o pip. Isso é do ambiente, não do card: use a imagem de deploy/sandbox.Dockerfile (sudo bash /opt/super-factory/deploy/construir-sandbox.sh), que já libera o pip.'
  }
  const achou = /(?:bash|sh): (?:line \d+: )?([A-Za-z0-9_.+-]{1,40}): (?:command )?not found/.exec(texto)
  if (!achou && execucao.codigo !== 127) return null
  const ferramenta = achou?.[1] ?? 'um comando'
  const extra = /^(ffmpeg|ffprobe)$/.test(ferramenta) ? ' Para ffmpeg, rode o script com --com-ffmpeg.' : ''
  return `A imagem do sandbox não tem "${ferramenta}". Isso é do ambiente, não do card: o operador constrói a imagem com Python e git (sudo bash /opt/super-factory/deploy/construir-sandbox.sh) e aponta SUPER_FACTORY_SANDBOX_IMAGE para ela.${extra}`
}

function rabo(execucao: Execucao, linhas = 30): string {
  const texto = `${execucao.saida}\n${execucao.erro}`.trim().split('\n')
  return texto.slice(-linhas).join('\n')
}

function checkDoSandbox(execucao: Execucao | null, verificacao: Verificacao): Estado['checks'][number] {
  if (!execucao) {
    return { nome: 'testes-no-sandbox', resultado: 'NOT_RUN', comando: null, evidencia: `Sem comando de teste no repositório (${verificacao.origem}).` }
  }
  const resultado = execucao.codigo === 0 && !execucao.estourou ? 'PASS' : 'FAIL'
  const status = execucao.estourou ? 'tempo esgotado' : `código de saída ${execucao.codigo}`
  return {
    nome: 'testes-no-sandbox',
    resultado,
    comando: execucao.comando,
    evidencia: `Observado no sandbox: ${status}, ${execucao.ms} ms.\n${resultado === 'FAIL' && dicaDoSandbox(execucao) ? `${dicaDoSandbox(execucao)}\n` : ''}${rabo(execucao)}`.slice(0, 3000),
  }
}

export type ResultadoAutonomo = { estado: Estado; branch: string | null; verificacao: Verificacao | null }

/**
 * O que passa de uma fase para a outra. Vai para o snapshot do workflow, então
 * não carrega segredo nem o container: o token é recalculado das credenciais
 * e o container fica na sessão.
 */
export type ContextoAutonomo = ResultadoAutonomo & {
  estatistica: string | null
  /** Branch do card pai, quando este card está empilhado sobre outro (PR em pilha). */
  pilha?: string | null
  /** Convenções lidas do repositório clonado. */
  convencoes?: string | null
  /** Mapa de funcionalidades do repositório clonado. */
  mapa?: string | null
  /** Pontos de atenção da prontidão do repositório, para o PR. */
  atencao?: string[]
}

/** O que vive só na memória durante a execução: o container do card. */
export type SessaoAutonomo = { executor: Executor | null }

export type FaseAutonomo = {
  id: string
  titulo: string
  descricao: string
  /** Verbos que o Studio gira enquanto a fase roda. */
  verbos: string[]
  executar: (contexto: ContextoAutonomo, deps: DepsAutonomo, sessao: SessaoAutonomo) => Promise<ContextoAutonomo>
}

function pararCom(contexto: ContextoAutonomo, motivo: string): ContextoAutonomo {
  return { ...contexto, estado: parar(contexto.estado, motivo) }
}

function executorDa(sessao: SessaoAutonomo): Executor {
  if (!sessao.executor) throw new Error('O sandbox deste card não está mais aberto. Rode o modo autônomo de novo.')
  return sessao.executor
}

export const FASES_AUTONOMO: FaseAutonomo[] = [
  {
    id: 'triar',
    titulo: 'Triar o card',
    descricao: 'Especifica o card, confere o repositório e as credenciais e escolhe a branch de trabalho. Nada roda ainda.',
    verbos: ['Triando…', 'Lendo o card…', 'Especificando…', 'Escolhendo a branch…'],
    async executar(contexto, deps) {
      const estado = especificar(contexto.estado)
      if (estado.parado) return { ...contexto, estado }
      try {
        alvoDoClone(estado, deps.credenciais ?? {})
        return { ...contexto, estado, branch: nomeDaBranch(estado) }
      } catch (erro) {
        return { ...contexto, estado: parar(estado, erro instanceof Error ? erro.message : 'Repositório inválido.') }
      }
    },
  },
  {
    id: 'abrir-sandbox',
    titulo: 'Abrir o sandbox',
    descricao: 'Sobe um container Docker isolado, só deste card. Todo código e todo teste rodam lá dentro.',
    verbos: ['Subindo o container…', 'Isolando o card…', 'Preparando o sandbox…'],
    async executar(contexto, deps, sessao) {
      try {
        sessao.executor = await deps.criarExecutor(contexto.estado.card.id)
      } catch (erro) {
        return pararCom(contexto, erro instanceof Error ? erro.message : 'O sandbox não abriu.')
      }
      const estado = anotarAuto(
        { ...contexto.estado, card: { ...contexto.estado.card, coluna: 'build', branchHead: contexto.branch } },
        'implementation',
        `Sandbox ${sessao.executor.tipo} aberto para ${contexto.estado.card.id}.`,
      )
      return { ...contexto, estado }
    },
  },
  {
    id: 'clonar-e-preparar',
    titulo: 'Clonar e preparar',
    descricao: 'Clona a branch base, cria a branch de trabalho e instala as dependências com o comando do próprio repositório.',
    verbos: ['Clonando…', 'Criando a branch…', 'Lendo o package.json…', 'Instalando dependências…'],
    async executar(contexto, deps, sessao) {
      const executor = executorDa(sessao)
      const alvo = alvoDoClone(contexto.estado, deps.credenciais ?? {})
      const branch = contexto.branch ?? nomeDaBranch(contexto.estado)
      const base = validarBranch(contexto.estado.card.branchBase)
      const clone = await executor.executar(
        `git -c http.extraHeader="$FACTORY_GIT_AUTH" clone --depth 50 --branch '${base}' '${alvo.url}' '${PASTA_DO_REPOSITORIO}'`,
        { cwd: '/workspace', env: alvo.env, timeoutMs: 5 * 60_000 },
      )
      if (clone.codigo !== 0) return pararCom(contexto, `O clone falhou: ${rabo(clone, 5)}`)
      await executor.executar(`git checkout -b '${branch}' && git config user.name 'Super Factory' && git config user.email 'factory@super-factory.local'`)
      let estado = anotarAuto(contexto.estado, 'implementation', `Repositório clonado na base ${base}. Branch ${branch}.`)
      const verificacao = await descobrirVerificacao(executor)
      if (verificacao.instalar) {
        const instalacao = await executor.executar(verificacao.instalar, { timeoutMs: 15 * 60_000 })
        estado = anotarAuto(estado, 'implementation', `Dependências: ${verificacao.instalar} → código ${instalacao.codigo}.`)
        if (instalacao.codigo !== 0) return { ...contexto, verificacao, estado: parar(estado, `A instalação falhou: ${rabo(instalacao, 5)}${dicaDoSandbox(instalacao) ? ` ${dicaDoSandbox(instalacao)}` : ''}`) }
      }
      // O que o repositório pede de quem contribui entra no pedido do construtor.
      const convencoes = await lerConvencoes(executor)
      if (convencoes) estado = anotarAuto(estado, 'implementation', `Convenções do repositório lidas (${(convencoes.match(/^### /gm) ?? []).length} arquivo(s)).`)
      // Baseline: o que já falhava ANTES da mudança, para não culpar o card por uma falha antiga.
      if (deps.verificacaoCompleta) {
        const baseline = await rodarBaseline(executor, verificacao)
        estado = { ...estado, checks: [...estado.checks.filter((c) => !c.nome.startsWith('baseline:')), ...baseline] }
        if (baseline.length > 0) estado = anotarAuto(estado, 'verification', `Baseline antes da mudança: ${baseline.map((c) => `${c.nome.replace('baseline:', '')} ${c.resultado}`).join(', ')}.`)
      }
      // Mapa e prontidão: o que há no repositório e o que falta para provar uma mudança nele.
      let mapa: string | null = null
      let atencao: string[] = []
      const mapaGerado = await gerarMapaDoRepositorio(executor).catch(() => null)
      if (mapaGerado) {
        mapa = mapaGerado.texto
        estado = anotarAuto(estado, 'implementation', `Mapa do repositório gerado (${mapaGerado.arquivos} arquivos, ${mapaGerado.hash}).`)
        try {
          deps.guardarMapa?.(contexto.estado.card.repositorio, mapaGerado)
        } catch {}
      }
      const prontidao = await diagnosticarProntidao(executor, verificacao.verificar, verificacao.extras ?? []).catch(() => null)
      if (prontidao) {
        estado = anotarAuto(estado, 'implementation', prontidaoEmTexto(prontidao))
        atencao = atencaoDeProntidao(prontidao)
      }
      // O app abria no navegador antes da mudança? Sem isso, não dá para chamar de regressão o que ele faz depois.
      if (deps.navegador && deps.verificacaoCompleta) {
        const antes = await verificarAppNoNavegador(executor, gerenciadorDe(verificacao), false, verificacao.pasta ?? '').catch(() => null)
        if (antes) {
          estado = { ...estado, checks: [...estado.checks.filter((c) => c.nome !== 'baseline:app'), { ...antes.check, nome: 'baseline:app' }] }
          estado = anotarAuto(estado, 'verification', `Baseline do app no navegador: ${antes.check.resultado}.`)
        }
      }
      return { ...contexto, estado, verificacao, convencoes, mapa, atencao }
    },
  },
  {
    id: 'construir-e-testar',
    titulo: 'Construir e testar',
    descricao: 'O agente construtor escreve o código e a Factory roda os testes do repositório. Se falhar, ele lê o erro e tenta de novo.',
    verbos: ['Lendo o código…', 'Escrevendo…', 'Rodando os testes…', 'Lendo o erro…', 'Corrigindo…', 'Conferindo evidência…'],
    async executar(contexto, deps, sessao) {
      const executor = executorDa(sessao)
      const verificacao = contexto.verificacao ?? (await descobrirVerificacao(executor))
      let estado = contexto.estado
      const tentativas = Math.max(1, deps.tentativas ?? 2)
      let teste: Execucao | null = null
      let ultimoResumo = ''
      let mapaDeCriterios: Array<{ n: number; testes: string[] }> | null = null
      for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
        // Teto de custo: antes de gastar mais, confere o que ainda cabe; o implementador interrompe a geração quando chega nele.
        const gastoDoCard = (estado.uso?.entrada ?? 0) + (estado.uso?.saida ?? 0)
        const resta = restanteDeTokens(deps.tetos ?? SEM_TETOS, gastoDoCard, deps.gastoDoDia?.() ?? 0)
        if (resta && resta.tokens <= 0) return pararCom({ ...contexto, estado, verificacao }, mensagemDoTeto(resta.nivel, resta.gasto, resta.teto))
        let tentado: Awaited<ReturnType<Implementador>>
        try {
          tentado = await deps.implementador({ estado, executor, verificacao, tentativa, falhaAnterior: teste, convencoes: contexto.convencoes ?? null, mapa: contexto.mapa ?? null , orcamento: resta ? { tokens: resta.tokens, nivel: resta.nivel } : null })
        } catch (erro) {
          if (!(erro instanceof ErroDeTeto)) throw erro
          // O agente foi interrompido no meio: o que ele gastou conta, o card para e nenhum PR sai pela metade.
          const gasto = erro.uso.entrada + erro.uso.saida
          deps.registrarGasto?.(`card:${estado.card.id}`, gasto)
          estado = { ...estado, uso: { entrada: (estado.uso?.entrada ?? 0) + erro.uso.entrada, saida: (estado.uso?.saida ?? 0) + erro.uso.saida } }
          // O teto absoluto e o que já havia gasto neste nível vêm de quem calculou o orçamento (resta).
          return pararCom({ ...contexto, estado, verificacao }, resta ? mensagemDoTeto(resta.nivel, resta.gasto + gasto, resta.teto) : erro.message)
        }
        const { resumo, uso, acoes, criterios: mapaDoConstrutor, plano, notasDeMemoria } = tentado
        if (plano?.length) estado = { ...estado, plano }
        if (notasDeMemoria) estado = { ...estado, notasDeMemoria }
        if (uso) deps.registrarGasto?.(`card:${estado.card.id}`, uso.entrada + uso.saida)
        ultimoResumo = resumo
        if (mapaDoConstrutor?.length) mapaDeCriterios = mapaDoConstrutor
        estado = anotarAuto(estado, 'implementation', `Tentativa ${tentativa}: ${resumo}`, 'reported')
        if (uso) estado = { ...estado, uso: { entrada: (estado.uso?.entrada ?? 0) + uso.entrada, saida: (estado.uso?.saida ?? 0) + uso.saida } }
        if (acoes?.length) estado = { ...estado, acoes: [...(estado.acoes ?? []), ...acoes.map((a) => ({ ...a, tentativa }))].slice(-300) }
        teste = verificacao.verificar ? await executor.executar(verificacao.verificar, { timeoutMs: 20 * 60_000 }) : null
        estado = anotarAuto(estado, 'verification', teste ? `${verificacao.verificar} → código ${teste.codigo}.` : 'Sem comando de teste no repositório.')
        if (!teste || teste.codigo === 0) break
      }
      // Tudo o que o sandbox observa depois de uma tentativa: testes, lint/typecheck/build, vermelho→verde, app, critérios e ancoragem.
      type Mapa = Array<{ n: number; testes: string[] }>
      const avaliar = async (base: Estado, testeFinal: Execucao | null, mapa: Mapa | null, resumo: string): Promise<{ estado: Estado; erro?: string }> => {
        let est = base
        const check = checkDoSandbox(testeFinal, verificacao)
        est = { ...est, checks: [...est.checks.filter((item) => item.nome !== 'testes-no-sandbox'), check], evidencia: 'CURRENT', card: { ...est.card, coluna: 'qa' } }
        if (deps.verificacaoCompleta) {
          // Lint, typecheck e build: cada um é um check, comparado com o baseline.
          const extras = await rodarExtras(executor, verificacao.extras ?? [])
          // Bug: o teste novo precisa falhar sem a correção e passar com ela.
          const rv = check.resultado === 'PASS' ? await verificarVermelhoVerde(executor, verificacao, est.card.rota) : null
          if (rv && !rv.restaurou) return { estado: est, erro: 'Não consegui devolver o código ao lugar depois de rodar os testes sem a correção. O trabalho do construtor está guardado no stash do sandbox; rode o card de novo.' }
          // O app no navegador: sobe, abre, lê o console e guarda a captura de tela.
          let appCheck: typeof est.checks = []
          if (deps.navegador && check.resultado === 'PASS') {
            const app = await verificarAppNoNavegador(executor, gerenciadorDe(verificacao), true, verificacao.pasta ?? '').catch(() => null)
            if (app) {
              appCheck = [app.check]
              let onde: string | null = null
              if (app.captura.png) {
                try {
                  onde = deps.guardarCaptura?.(est.card.id, app.captura.png) ?? null
                } catch {}
              }
              if (onde) appCheck = [{ ...app.check, evidencia: `${app.check.evidencia}\nCaptura de tela guardada na Factory: ${onde}` }]
            }
          }
          const novos = [...extras, ...(rv ? [rv.check] : []), ...appCheck]
          const nomes = new Set(novos.map((c) => c.nome))
          est = { ...est, checks: [...est.checks.filter((c) => !nomes.has(c.nome)), ...novos] }
          if (novos.length > 0) est = anotarAuto(est, 'verification', `Verificações: ${novos.map((c) => `${c.nome} ${c.resultado}`).join(', ')}.`)
        }
        // Resultado por critério: o que o construtor apontou, conferido contra o diff e a suíte que o sandbox rodou.
        {
          const mudados = (await executor.executar('git ls-files -m -o --exclude-standard')).saida.split('\n').map((l) => l.trim()).filter(Boolean)
          const criterios = resultadoPorCriterio({ criterios: est.card.criterios, mapa, arquivosMudados: mudados, checks: est.checks, parado: false, motivo: null })
          est = { ...est, criterios }
          if (criterios.length) est = anotarAuto(est, 'verification', `Critérios de aceite: ${contagemDosCriterios(criterios)}.`)
        }
        // O que o construtor afirmou contra o que fez.
        const achadosDeAncoragem = auditarAcoes(resumo, est.acoes ?? [])
        if (achadosDeAncoragem.length > 0) est = { ...est, achados: [...est.achados.filter((a) => !a.id.startsWith('ANC-')), ...achadosDeAncoragem] }
        return { estado: est }
      }
      const primeira = await avaliar(estado, teste, mapaDeCriterios, ultimoResumo)
      if (primeira.erro) return pararCom({ ...contexto, estado: primeira.estado, verificacao }, primeira.erro)
      estado = primeira.estado
      const check = estado.checks.find((c) => c.nome === 'testes-no-sandbox')!
      // Melhoria (RSI fraco): o Improver olha a evidência e propõe outra abordagem; o Worker refaz; fica o que pontua mais.
      if (deps.melhoria && deps.melhorador && check.resultado === 'PASS') {
        for (let rodada = 1; rodada <= deps.melhoria.rodadas; rodada++) {
          const antes = pontuarTentativa(estado)
          const fraquezas = fraquezasDaTentativa(estado)
          if (fraquezas.length === 0) break
          const gastoAntes = (estado.uso?.entrada ?? 0) + (estado.uso?.saida ?? 0)
          const resta = restanteDeTokens(deps.tetos ?? SEM_TETOS, gastoAntes, deps.gastoDoDia?.() ?? 0)
          if (resta && resta.tokens <= 0) {
            estado = anotarAuto(estado, 'verification', `Melhoria não tentada: ${mensagemDoTeto(resta.nivel, resta.gasto, resta.teto)}`)
            break
          }
          // Foto do que já está bom: um commit provisório, desfeito logo depois, para poder voltar se a tentativa nova não valer.
          const foto = await executor.executar("git add -A && git commit -q -m 'sf-snapshot'")
          if (foto.codigo !== 0) break
          const sha = (await executor.executar('git rev-parse HEAD')).saida.trim()
          const manter = () => executor.executar(`git reset -q ${sha}~1`)
          const voltar = () => executor.executar(`git reset -q --hard ${sha} && git clean -fdq && git reset -q ${sha}~1`)
          const conferir = async () => (await executor.executar('git rev-parse HEAD')).saida.trim() === (await executor.executar(`git rev-parse ${sha}~1`)).saida.trim()
          let proposta = ''
          let usoDaRodada = { entrada: 0, saida: 0 }
          try {
            const m = await deps.melhorador({ estado, fraquezas, resumo: ultimoResumo, pontuacao: antes })
            proposta = m.proposta
            if (m.uso) {
              usoDaRodada = { entrada: m.uso.entrada, saida: m.uso.saida }
              deps.registrarGasto?.(`melhoria:${estado.card.id}`, m.uso.entrada + m.uso.saida)
            }
          } catch (erro) {
            await manter()
            // Limite do provedor na rodada opcional: a melhoria é descartada como sempre, mas a pausa vale para os próximos cards.
            const limite = limiteDoProvedor(erro)
            if (limite) registrarLimiteDoModelo(limite)
            estado = anotarAuto(estado, 'verification', `Melhoria não feita: o Improver falhou (${erro instanceof Error ? erro.message.slice(0, 120) : 'erro'}).`)
            break
          }
          estado = { ...estado, uso: { entrada: (estado.uso?.entrada ?? 0) + usoDaRodada.entrada, saida: (estado.uso?.saida ?? 0) + usoDaRodada.saida } }
          const restaDepois = restanteDeTokens(deps.tetos ?? SEM_TETOS, (estado.uso?.entrada ?? 0) + (estado.uso?.saida ?? 0), deps.gastoDoDia?.() ?? 0)
          let refeito: Awaited<ReturnType<Implementador>> | null = null
          let motivoDeNao = ''
          if (restaDepois && restaDepois.tokens <= 0) motivoDeNao = mensagemDoTeto(restaDepois.nivel, restaDepois.gasto, restaDepois.teto)
          else {
            try {
              refeito = await deps.implementador({ estado, executor, verificacao, tentativa: tentativas + rodada, falhaAnterior: null, convencoes: contexto.convencoes ?? null, mapa: contexto.mapa ?? null, melhoria: proposta, orcamento: restaDepois ? { tokens: restaDepois.tokens, nivel: restaDepois.nivel } : null })
            } catch (erro) {
              if (erro instanceof ErroDeTeto) {
                estado = { ...estado, uso: { entrada: (estado.uso?.entrada ?? 0) + erro.uso.entrada, saida: (estado.uso?.saida ?? 0) + erro.uso.saida } }
                deps.registrarGasto?.(`card:${estado.card.id}`, erro.uso.entrada + erro.uso.saida)
                motivoDeNao = erro.message
              } else {
                const limite = limiteDoProvedor(erro)
                if (limite) registrarLimiteDoModelo(limite)
                motivoDeNao = `o Worker falhou (${erro instanceof Error ? erro.message.slice(0, 120) : 'erro'})`
              }
            }
          }
          if (!refeito) {
            await voltar()
            if (!(await conferir())) return pararCom({ ...contexto, estado, verificacao }, 'Não consegui devolver o código ao lugar depois de uma rodada de melhoria. Rode o card de novo.')
            estado = anotarAuto({ ...estado, melhorias: [...(estado.melhorias ?? []), { rodada, antes: antes.pontos, depois: antes.pontos, aceita: false, proposta: proposta.slice(0, 600) }] }, 'verification', `Melhoria descartada: ${motivoDeNao}`)
            break
          }
          if (refeito.uso) {
            deps.registrarGasto?.(`card:${estado.card.id}`, refeito.uso.entrada + refeito.uso.saida)
            estado = { ...estado, uso: { entrada: (estado.uso?.entrada ?? 0) + refeito.uso.entrada, saida: (estado.uso?.saida ?? 0) + refeito.uso.saida } }
          }
          const acoes2 = refeito.acoes?.length ? [...(estado.acoes ?? []), ...refeito.acoes.map((a) => ({ ...a, tentativa: tentativas + rodada }))].slice(-300) : estado.acoes
          const teste2 = verificacao.verificar ? await executor.executar(verificacao.verificar, { timeoutMs: 20 * 60_000 }) : null
          const nova = await avaliar({ ...estado, ...(acoes2 ? { acoes: acoes2 } : {}) }, teste2, refeito.criterios?.length ? refeito.criterios : mapaDeCriterios, refeito.resumo)
          const depois = pontuarTentativa(nova.estado)
          const registro = { rodada, antes: antes.pontos, depois: depois.pontos, proposta: proposta.slice(0, 600) }
          if (!nova.erro && melhorou(antes, depois, nova.estado.checks.find((c) => c.nome === 'testes-no-sandbox')?.resultado)) {
            await manter()
            if (!(await conferir())) return pararCom({ ...contexto, estado, verificacao }, 'Não consegui devolver o código ao lugar depois de uma rodada de melhoria. Rode o card de novo.')
            ultimoResumo = refeito.resumo
            if (refeito.criterios?.length) mapaDeCriterios = refeito.criterios
            estado = anotarAuto({ ...nova.estado, melhorias: [...(estado.melhorias ?? []), { ...registro, aceita: true }] }, 'verification', `Melhoria aceita: ${antes.pontos} → ${depois.pontos} pontos.`)
          } else {
            await voltar()
            if (!(await conferir())) return pararCom({ ...contexto, estado, verificacao }, 'Não consegui devolver o código ao lugar depois de uma rodada de melhoria. Rode o card de novo.')
            estado = anotarAuto({ ...estado, ...(acoes2 ? { acoes: acoes2 } : {}), melhorias: [...(estado.melhorias ?? []), { ...registro, aceita: false }] }, 'verification', `Melhoria descartada: ${antes.pontos} → ${depois.pontos} pontos${nova.erro ? ` (${nova.erro.slice(0, 80)})` : ''}. Ficou o resultado anterior.`)
            break
          }
        }
      }
      return { ...contexto, estado, verificacao }
    },
  },
  {
    id: 'revisar-e-enviar',
    titulo: 'Revisar e enviar',
    descricao: 'Confere se houve mudança, procura segredo no diff, faz o commit e envia a branch. Nunca envia para main.',
    verbos: ['Lendo o diff…', 'Procurando segredo…', 'Fazendo o commit…', 'Enviando a branch…'],
    async executar(contexto, deps, sessao) {
      const executor = executorDa(sessao)
      const branch = contexto.branch ?? nomeDaBranch(contexto.estado)
      let estado = contexto.estado
      const mudancas = await executor.executar('git status --porcelain')
      if (!mudancas.saida.trim()) return pararCom(contexto, 'O agente não mudou nenhum arquivo.')
      // Memória do repositório: entra neste mesmo PR e só vale se uma pessoa mesclar (nunca é gravada fora do PR).
      if (deps.memoria !== false && memoriaLigada()) estado = await gravarMemoria(executor, estado, contexto.verificacao ?? null)
      const diff = await executor.executar('git add -A && git diff --cached')
      const segredos = varrerSegredos(diff.saida)
      if (segredos.encontrado) return pararCom(contexto, `O diff tem padrão de segredo (${segredos.rotulos.join(', ')}). Nada foi enviado.`)
      const estatistica = (await executor.executar('git diff --cached --stat')).saida.trim()
      // Auditoria de slop no diff (determinística): teste enfraquecido deixa o PR em rascunho; o resto vira nota.
      const slop = auditarDiff((await executor.executar('git diff --cached -U0 --no-color')).saida)
      const checkDeTestes = checkDosTestes(slop)
      estado = {
        ...estado,
        achados: [...estado.achados.filter((a) => !a.id.startsWith('SLP-')), ...slop.achados],
        checks: [...estado.checks.filter((c) => c.nome !== 'testes-preservados'), ...(checkDeTestes ? [checkDeTestes] : [])],
      }
      if (slop.achados.length) estado = anotarAuto(estado, 'verification', `Auditoria de slop: ${slop.enfraquece ? `os testes ficaram mais fracos (${slop.enfraquece})` : `${slop.achados.length} nota(s)`}.`)
      // Orçamento de tamanho: PR grande não é bloqueado, mas leva o aviso e uma proposta de divisão em PRs empilhados.
      const orcamentoDoPr = textoDoOrcamento(lerNumstat((await executor.executar('git diff --cached --numstat')).saida), deps.orcamentoDePr ?? lerOrcamento())
      if (orcamentoDoPr.length > 0) estado = anotarAuto(estado, 'verification', orcamentoDoPr[0]!.split('\n')[0]!)
      const mensagem = `${estado.card.id}: ${estado.card.titulo}`.replace(/'/g, '')
      const commit = await executor.executar(`git commit -q -m '${mensagem}' --author='${AUTOR}'`)
      if (commit.codigo !== 0) return pararCom(contexto, `O commit falhou: ${rabo(commit, 5)}`)
      const alvo = alvoDoClone(estado, deps.credenciais ?? {})
      const push = await executor.executar(`git -c http.extraHeader="$FACTORY_GIT_AUTH" push -u origin '${branch}'`, { env: alvo.env, timeoutMs: 5 * 60_000 })
      if (push.codigo !== 0) return pararCom(contexto, `O push falhou: ${rabo(push, 5)}`)
      estado = anotarAuto({ ...estado, card: { ...estado.card, coluna: 'review' } }, 'delivery', `Branch ${branch} enviada.`)
      return { ...contexto, estado, estatistica, atencao: [...(contexto.atencao ?? []), ...orcamentoDoPr] }
    },
  },
  {
    id: 'abrir-pull-request',
    titulo: 'Abrir o pull request',
    descricao: 'Abre o PR com critérios de aceite e a evidência do sandbox. Pronto para revisão se os testes passaram; rascunho se não. O merge fica com uma pessoa.',
    verbos: ['Redigindo o PR…', 'Anexando a evidência…', 'Abrindo o pull request…', 'Esperando o gate…'],
    async executar(contexto, deps) {
      let estado = contexto.estado
      const branch = contexto.branch ?? nomeDaBranch(estado)
      const base = validarBranch(estado.card.branchBase)
      const check = estado.checks.find((item) => item.nome === 'testes-no-sandbox') ?? checkDoSandbox(null, contexto.verificacao ?? { instalar: null, verificar: null, origem: 'desconhecido' })
      const ver = veredito({ checks: estado.checks.some((c) => c.nome === 'testes-no-sandbox') ? estado.checks : [...estado.checks, check] })
      const passou = ver.passou
      const achado = (nome: string) => estado.checks.find((c) => c.nome === nome)
      const linhasDeChecks = ['lint', 'typecheck', 'build', 'vermelho-verde', 'app-no-navegador', 'testes-preservados'].flatMap((nome) => {
        const c = achado(nome)
        if (!c) return []
        const antes = achado(`baseline:${nome === 'app-no-navegador' ? 'app' : nome}`)
        return [`- ${nome === 'vermelho-verde' ? 'Vermelho→verde' : nome === 'app-no-navegador' ? 'App no navegador' : nome === 'testes-preservados' ? 'Testes preservados' : nome}${c.comando ? ` (\`${c.comando}\`)` : ''} → **${c.resultado}**${antes ? ` (antes da mudança: ${antes.resultado})` : ''}`]
      })
      const pontosDeAtencao = [...ver.notas, ...estado.achados.filter((a) => a.id.startsWith('ANC-') || a.id.startsWith('SLP-')).map((a) => a.texto), ...(achado('vermelho-verde')?.resultado === 'NOT_RUN' ? [achado('vermelho-verde')!.evidencia] : []), ...(achado('app-no-navegador')?.resultado === 'FAIL' ? [`App no navegador: ${achado('app-no-navegador')!.evidencia.slice(0, 700)}`] : []), ...(contexto.atencao ?? [])]
      const corpo = [
        `## ${estado.card.id}: ${estado.card.titulo}`,
        '',
        estado.card.descricao,
        '',
        ...(issueDeOrigem(estado.card)
          ? [
              '### Demanda de origem',
              // Com os testes verdes e o PR direto na branch principal, o merge (de uma pessoa) fecha a issue. Em rascunho ou empilhado, só referencia.
              passou && !contexto.pilha ? `Closes #${issueDeOrigem(estado.card)}` : `Refs #${issueDeOrigem(estado.card)}`,
              '',
            ]
          : []),
        '### Critérios de aceite',
        ...estado.card.criterios.map((criterio) => `- [ ] ${criterio}`),
        '',
        ...(estado.criterios?.length
          ? ['### Resultado por critério', ...estado.criterios.map((c) => `${c.n}. ${c.texto} → **${c.status}**\n   ${c.evidencia}`), '']
          : []),
        ...linhasDoPlano(estado.plano),
        ...(estado.memoria
          ? ['### Memória do repositório', `Este PR também atualiza \`${estado.memoria.arquivo}\` (bloco "Aprendido pela Factory"${estado.memoria.fatos ? ', com como instalar e testar, medido no sandbox' : ''}${estado.memoria.notas ? `, e ${estado.memoria.notas} nota(s) do construtor, relatadas e não medidas` : ''}). Mesclar aprova a memória junto com o código; se algo estiver errado, corrija ou apague antes do merge.`, '']
          : []),
        ...(estado.melhorias?.length
          ? ['### Melhoria (Improver)', ...estado.melhorias.map((m) => `- Rodada ${m.rodada}: ${m.antes} → ${m.depois} pontos, **${m.aceita ? 'adotada' : 'descartada (ficou o resultado anterior)'}**. Proposta: ${m.proposta.replace(/\s+/g, ' ').slice(0, 300)}`), '']
          : []),
        '### Evidência do sandbox',
        `- Teste: \`${check.comando ?? 'nenhum'}\` → **${check.resultado}**${achado('baseline:testes') ? ` (antes da mudança: ${achado('baseline:testes')!.resultado})` : ''}`,
        ...linhasDeChecks,
        '',
        '```',
        check.evidencia.slice(0, 2500),
        '```',
        '',
        ...(pontosDeAtencao.length > 0 ? ['### Pontos de atenção', ...pontosDeAtencao.map((t) => `- ${t}`), ''] : []),
        '### Arquivos',
        '```',
        (contexto.estatistica ?? '').slice(0, 2000),
        '```',
        '',
        ...(contexto.pilha
          ? [
              '### Pull request em pilha',
              `Este PR está **empilhado** sobre a branch \`${contexto.pilha}\`, de outro card, e não direto sobre a branch principal. Faça o merge **de baixo para cima**: primeiro o PR da base. Depois confira se este passou a apontar para a branch principal.`,
              '',
            ]
          : []),
        passou
          ? 'Aberto pela Super Factory. Merge e deploy ficam com uma pessoa.'
          : `Aberto como rascunho: ${ver.motivos.join('; ')}. Merge e deploy ficam com uma pessoa.`,
      ].join('\n')
      const titulo = `${estado.card.id}: ${estado.card.titulo}`.slice(0, 120)
      const pr =
        estado.card.provedor === 'github'
          ? await criarRascunhoGithub(estado.card.repositorio, titulo, corpo, base, branch, deps.github, { rascunho: !passou })
          : await criarRascunhoAzure(estado.card.repositorio, titulo, corpo, base, branch, deps.azure, { rascunho: !passou })
      estado = {
        ...estado,
        entrega: { modo: pr.modo, provedor: estado.card.provedor, ok: pr.ok, itemId: null, itemUrl: null, pullRequestId: pr.id, pullRequestUrl: pr.url, nota: pr.nota },
      }
      if (!pr.ok) return { ...contexto, estado: parar(estado, pr.nota) }
      estado = anotarAuto(estado, 'human-review', `${pr.nota} Aguardando revisão humana para o merge.`)
      // Avisa na issue de origem, uma vez só (comentário com marcador). Falhar aqui não derruba o card: o PR já está aberto.
      const origem = issueDeOrigem(estado.card)
      if (origem && pr.modo === 'live' && pr.url && deps.comentarNaDemanda !== false) {
        const aviso = await comentarIssueGithub(
          estado.card.repositorio,
          origem,
          [`A Super Factory abriu o pull request ${pr.url} para esta issue.`, '', `- Testes no sandbox: **${check.resultado}** (\`${check.comando ?? 'nenhum'}\`).`, `- ${passou ? 'Pronto para revisão.' : `Aberto como rascunho: ${ver.motivos.join('; ')}.`}`, '- O merge é de uma pessoa.'].join('\n'),
          deps.github,
          { marcador: `pr:${pr.url}` },
        )
        estado = anotarAuto(estado, 'human-review', aviso.ok ? (aviso.jaExistia ? `A issue #${origem} já tinha o aviso deste PR.` : `Avisei na issue #${origem}.`) : `Não consegui avisar na issue #${origem}: ${aviso.nota}`, 'reported')
      }
      return { ...contexto, estado: { ...estado, desfecho: 'em-andamento' } }
    },
  },
]

/**
 * Um ensaio não pode parecer entrega de verdade: a entrega vira "fixture", sem número nem link de
 * pull request, e a trilha do card diz que nada foi clonado, escrito ou enviado.
 */
export function marcarEnsaio(estado: Estado): Estado {
  const entrega = estado.entrega
    ? {
        ...estado.entrega,
        modo: 'fixture' as const,
        pullRequestId: null,
        pullRequestUrl: null,
        nota: 'ENSAIO: nada foi clonado, escrito nem enviado, e nenhum pull request existe. Rode sem ensaio para valer.',
      }
    : estado.entrega
  return anotarAuto({ ...estado, entrega }, estado.estagio, 'ENSAIO: percurso simulado, com sandbox de mentira. Nenhum repositório foi tocado.', 'reported')
}

/** Número da issue de origem do card (GitHub), a partir da chave que o gatilho e a onda gravam em itemExterno. Só vale no mesmo repositório do card. */
export function issueDeOrigem(card: Pick<Card, 'itemExterno' | 'repositorio' | 'provedor'>): number | null {
  if (card.provedor !== 'github' || !card.itemExterno) return null
  const achado = /^issue:([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})#(\d{1,7})$/.exec(card.itemExterno)
  if (!achado || (achado[1] as string).toLowerCase() !== card.repositorio.toLowerCase()) return null
  return Number(achado[2])
}

/** Liga o card à issue de onde veio o pedido: o PR passa a referenciá-la e a Factory avisa nela. */
function ligarAIssue(estado: Estado, issue?: number): Estado {
  if (!issue || !Number.isInteger(issue) || issue < 1 || estado.card.provedor !== 'github') return estado
  return persistir({ ...estado, card: { ...estado.card, itemExterno: chaveDaIssue(estado.card.repositorio, issue) } })
}

export function contextoInicial(pedido: PedidoBruto, issue?: number, cardId?: string): ContextoAutonomo {
  // Card que já está no quadro: a execução parte dele (mesmo ID, mesma issue de origem), em vez de abrir um duplicado.
  const existente = cardId ? lerEstado().cards.find((c) => c.id === cardId) : undefined
  if (cardId && !existente) throw new Error(`O card ${cardId} não existe no quadro.`)
  const estado = iniciar(pedido, existente ? { cardId: existente.id, itemExterno: existente.itemExterno } : undefined)
  return { estado: ligarAIssue(existente?.onda ? { ...estado, card: { ...estado.card, onda: existente.onda } } : estado, issue), branch: null, verificacao: null, estatistica: null }
}

/** Leva um pedido do card ao pull request. Para no primeiro bloqueio e explica. */
export async function executarAutonomo(pedido: PedidoBruto, deps: DepsAutonomo, opcoes: { pilha?: string; issue?: number; cardId?: string } = {}): Promise<ResultadoAutonomo> {
  let contexto: ContextoAutonomo = { ...contextoInicial(pedido, opcoes.issue, opcoes.cardId), pilha: opcoes.pilha ?? null }
  const sessao: SessaoAutonomo = { executor: null }
  try {
    for (const fase of FASES_AUTONOMO) {
      contexto = await fase.executar(contexto, deps, sessao)
      if (contexto.estado.parado) break
    }
  } finally {
    await sessao.executor?.encerrar()
  }
  return { estado: contexto.estado, branch: contexto.branch, verificacao: contexto.verificacao }
}

/** Escreve o bloco de memória no AGENTS.md (se o repositório já tem um) ou em .factory/memoria.md. Falha aqui nunca para o card. */
export async function gravarMemoria(executor: Executor, estado: Estado, verificacao: Verificacao | null): Promise<Estado> {
  try {
    const testesPassaram = estado.checks.some((c) => c.nome === 'testes-no-sandbox' && c.resultado === 'PASS')
    const temAgents = (await executor.executar('test -f AGENTS.md && echo sim || true')).saida.trim() === 'sim'
    const arquivo = temAgents ? 'AGENTS.md' : ARQUIVO_PROPRIO
    const lido = await executor.executar(`cat '${arquivo}' 2>/dev/null || true`)
    const atual = lido.saida || null
    const notas = estado.notasDeMemoria ?? []
    const bloco = montarBloco({ cardId: estado.card.id, data: new Date().toISOString(), verificacao, testesPassaram, notas }, atual)
    if (!bloco) return estado
    const novo = aplicarBloco(atual, bloco, !temAgents)
    if (novo === atual) return estado
    const base64 = Buffer.from(novo, 'utf8').toString('base64')
    const escrita = await executor.executar(`mkdir -p .factory && printf '%s' '${base64}' | base64 -d > '${arquivo}'`)
    if (escrita.codigo !== 0) return anotarAuto(estado, 'delivery', `Memória do repositório não atualizada: ${escrita.erro.slice(0, 120)}`)
    return anotarAuto({ ...estado, memoria: { arquivo, fatos: testesPassaram && Boolean(verificacao?.verificar), notas: notas.length } }, 'delivery', `Memória do repositório atualizada em ${arquivo} (entra no PR; vale se uma pessoa mesclar).`)
  } catch {
    return estado
  }
}
