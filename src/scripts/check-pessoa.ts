// Memória amarrada ao login: o servidor grava o resourceId da pessoa da sessão, o Mastra ignora o do navegador
// e recusa com 403 a conversa de outra pessoa. O isolamento foi testado ao vivo com dois logins; aqui fica a regra.

import assert from 'node:assert/strict'
import fs from 'node:fs'

const { recursoDaPessoa, vincularPessoa } = await import('../super-factory/pessoa.ts')
const { RequestContext, MASTRA_RESOURCE_ID_KEY } = await import('@mastra/core/request-context')
assert.equal(recursoDaPessoa('JulioPessan'), 'pessoa:juliopessan')
assert.equal(recursoDaPessoa('a/b:c'), 'pessoa:abc', 'sem caracteres que mudem o sentido')
const contexto = new RequestContext()
assert.equal(vincularPessoa({ get: () => contexto }, { login: 'Ana', admin: false }), 'pessoa:ana')
assert.equal(contexto.get(MASTRA_RESOURCE_ID_KEY), 'pessoa:ana')
const outro = new RequestContext()
assert.equal(vincularPessoa({ get: () => outro }, null), null, 'sem login: nada muda')
assert.equal(vincularPessoa({ get: () => outro }, { login: 'servico', admin: false, servico: true }), null, 'token de serviço: nada muda')
assert.equal(outro.get(MASTRA_RESOURCE_ID_KEY), undefined)
assert.equal(vincularPessoa({}, { login: 'Ana', admin: false }), null, 'sem contexto do Mastra: não quebra')
const marca = fs.readFileSync(new URL('../super-factory/marca.ts', import.meta.url), 'utf8')
assert.ok(marca.indexOf('vincularPessoa(c, decisao.usuario)') > marca.indexOf("if (decisao.tipo === 'resposta') return decisao.resposta"), 'o middleware amarra a pessoa logo depois do porteiro')
assert.ok(marca.indexOf('vincularPessoa(c, decisao.usuario)') < marca.indexOf('await tratarAcesso('), 'e antes de qualquer rota')

console.log('check-pessoa: ok')
