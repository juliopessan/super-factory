import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CompositeFilesystem, LocalFilesystem, Workspace } from '@mastra/core/workspace'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Workspace dos agentes da Factory (aparece em Workspaces, no Studio), em duas montagens, ambas só de leitura:
// - /skills: as skills (o contrato super-factory, plano-de-feature, esteira e as do super-board);
// - /docs: a documentação de operação (primeira rodada, ensaio real, roadmaps).
// A raiz do repositório NÃO entra: ela tem .env e o cofre de chaves em data/. O AGENTS.md e o CLAUDE.md da raiz são para quem
// programa a Factory; os agentes daqui levam o contrato nas próprias instruções.
export const habilidades = new Workspace({
  id: 'habilidades',
  name: 'Habilidades',
  filesystem: new CompositeFilesystem({
    mounts: {
    '/skills': new LocalFilesystem({
      id: 'habilidades',
      basePath: path.join(root, 'skills'),
      readOnly: true,
      contained: true,
      instructions: 'As skills são só leitura. A skill super-factory manda no contrato: sem shell, sem merge, sem force-push e sem deploy. Para um documento de plano de feature, siga a skill plano-de-feature; para a esteira contínua, a skill esteira.',
    }),
    '/docs': new LocalFilesystem({
      id: 'documentos',
      basePath: path.join(root, 'docs'),
      readOnly: true,
      contained: true,
      instructions: 'Documentação de operação da Factory, só leitura: PRIMEIRA-RODADA.md (checklist e diagnóstico da VPS), ENSAIO-REAL.md e os roadmaps.',
    }),
    },
  }),
  skills: ['/skills'],
})
