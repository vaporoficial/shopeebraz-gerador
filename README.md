# Achadinhos Shopeebraz — versão corrigida

## O que foi corrigido

- A composição do PNG agora começa com um fundo branco opaco em todo o canvas. Isso evita que regiões transparentes nas quinas inferiores sejam exibidas como quadrados pretos em alguns visualizadores.
- O download e o fallback de cópia usam `canvas.toBlob()` e URL temporária, em vez de exportar diretamente por `toDataURL()`.
- O campo de link individual aceita URLs variadas e links copiados junto com texto.
- O processamento em massa também identifica URLs dentro de cada linha e remove pontuação colada no final.
- A resolução de links foi ampliada para parâmetros de redirecionamento comuns, links curtos e mais saltos de redirecionamento.
- A identificação da Shopee considera formatos adicionais de IDs e dados embutidos no HTML.
- A leitura de produtos do Magalu também considera metadados do Twitter e JSON-LD com `@graph`.
- A extração do Mercado Livre deixou de consultar a API de catálogo para todo tipo de link; agora usa o endpoint de catálogo quando a URL é `/p/MLB...` e mantém o fallback para itens clássicos.

## Como executar

Requer Node.js 18 ou superior.

1. Extraia o ZIP.
2. Abra um terminal na pasta do projeto.
3. Execute `npm install`.
4. Execute `npm start`.
5. Acesse `http://localhost:3000`.

## Credenciais opcionais da API de afiliados Shopee

Para consultar os dados e gerar link curto pela API oficial de afiliados, configure as variáveis de ambiente:

- `SHOPEE_APP_ID`
- `SHOPEE_SECRET`

Sem essas credenciais, o sistema tenta obter os dados disponíveis publicamente na página do produto. A disponibilidade depende das proteções e do formato de cada link/plataforma.

## Observação importante sobre links

O sistema agora aceita mais formatos e tenta resolver redirecionamentos, mas nenhuma solução baseada em leitura pública consegue garantir todos os links. Algumas URLs de afiliado exigem sessão, cookies, autorização da plataforma ou bloqueiam acessos automatizados. Quando isso acontecer, o sistema poderá não conseguir obter preço ou imagem automaticamente; o link original continua preservado para edição manual.
