const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const crypto = require('crypto');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const HEADERS_NAVEGADOR = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
};

// Baixa e converte imagem para Base64 no servidor (evita bloqueio CORS no Canvas)
async function baixarImagemBase64(imageUrl) {
  if (!imageUrl) return null;
  try {
    let cleanUrl = String(imageUrl).trim();
    if (cleanUrl.startsWith('//')) cleanUrl = 'https:' + cleanUrl;
    // Preferência por versão maior quando a Shopee manda thumbnail pequena
    cleanUrl = cleanUrl
      .replace(/_tn\./i, '.')
      .replace(/_tn_/i, '_')
      .replace(/@resize_w\d+/i, '')
      .replace(/\?.*$/, (q) => (q.includes('x-oss') ? q : ''));

    const response = await axios.get(cleanUrl, {
      responseType: 'arraybuffer',
      headers: {
        ...HEADERS_NAVEGADOR,
        Referer: 'https://shopee.com.br/',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8'
      },
      timeout: 12000,
      maxRedirects: 5
    });
    const contentType = response.headers['content-type'] || 'image/jpeg';
    if (!String(contentType).startsWith('image/')) {
      console.error('URL não retornou imagem:', cleanUrl, contentType);
      return null;
    }
    const base64 = Buffer.from(response.data).toString('base64');
    return `data:${contentType};base64,${base64}`;
  } catch (err) {
    console.error('Erro ao baixar imagem:', err.message);
    return null;
  }
}

// Extrai origin_link de URLs de afiliado Shopee (s.shopee.com.br / an_redir / shp.ee)
function extrairOriginLinkShopee(url) {
  try {
    const u = new URL(url);
    const origin =
      u.searchParams.get('origin_link') ||
      u.searchParams.get('originLink') ||
      u.searchParams.get('url') ||
      u.searchParams.get('redir') ||
      '';
    if (origin) {
      return decodeURIComponent(origin);
    }
  } catch (_) {}
  return null;
}

// Resolve redirecionamentos de links curtos (inclui s.shopee.com.br / shp.ee)
async function resolverUrlFinal(url) {
  // 1) Se já vier origin_link na própria URL (link de afiliado), usa direto
  const originFromQuery = extrairOriginLinkShopee(url);
  if (originFromQuery && /shopee\.com\.br|shopee\.br/i.test(originFromQuery)) {
    try {
      const resp = await axios.get(originFromQuery, {
        headers: HEADERS_NAVEGADOR,
        maxRedirects: 8,
        timeout: 12000,
        validateStatus: (s) => s >= 200 && s < 400
      });
      return {
        finalUrl: resp.request?.res?.responseUrl || originFromQuery,
        html: typeof resp.data === 'string' ? resp.data : ''
      };
    } catch (err) {
      return {
        finalUrl: originFromQuery,
        html: typeof err.response?.data === 'string' ? err.response.data : ''
      };
    }
  }

  // 2) Segue redirects normais
  try {
    const resp = await axios.get(url, {
      headers: HEADERS_NAVEGADOR,
      maxRedirects: 12,
      timeout: 12000,
      validateStatus: (s) => s >= 200 && s < 400
    });
    let finalUrl = resp.request?.res?.responseUrl || url;
    let html = typeof resp.data === 'string' ? resp.data : '';

    // Se ainda for página intermediária de afiliado, tenta origin_link no HTML/URL
    const originAgain = extrairOriginLinkShopee(finalUrl);
    if (originAgain && /shopee\.com\.br/i.test(originAgain)) {
      try {
        const resp2 = await axios.get(originAgain, {
          headers: HEADERS_NAVEGADOR,
          maxRedirects: 8,
          timeout: 12000
        });
        finalUrl = resp2.request?.res?.responseUrl || originAgain;
        html = typeof resp2.data === 'string' ? resp2.data : html;
      } catch (_) {
        finalUrl = originAgain;
      }
    }

    // Fallback: procura origin_link no HTML da página intermediária
    if ((!finalUrl || /s\.shopee\.com\.br|shp\.ee|an_redir/i.test(finalUrl)) && html) {
      const m =
        html.match(/origin_link=([^&"']+)/i) ||
        html.match(/"originUrl"\s*:\s*"([^"]+)"/i) ||
        html.match(/window\.location\s*=\s*["']([^"']+)["']/i);
      if (m) {
        const decoded = decodeURIComponent(m[1].replace(/\\u0026/g, '&'));
        if (/shopee\.com\.br/i.test(decoded)) {
          try {
            const resp3 = await axios.get(decoded, {
              headers: HEADERS_NAVEGADOR,
              maxRedirects: 8,
              timeout: 12000
            });
            finalUrl = resp3.request?.res?.responseUrl || decoded;
            html = typeof resp3.data === 'string' ? resp3.data : html;
          } catch (_) {
            finalUrl = decoded;
          }
        }
      }
    }

    return { finalUrl, html };
  } catch (err) {
    const redirectUrl =
      err.response?.headers?.location ||
      extrairOriginLinkShopee(url) ||
      url;
    return {
      finalUrl: redirectUrl,
      html: typeof err.response?.data === 'string' ? err.response.data : ''
    };
  }
}

// 1. Extração Mercado Livre
async function extrairMercadoLivre(url, html) {
  const matchId = url.match(/MLB-?(\d+)/i) || html.match(/MLB-?(\d+)/i);
  if (matchId) {
    const itemId = `MLB${matchId[1]}`;
    const { data } = await axios.get(`https://api.mercadolibre.com/items/${itemId}`, {
      timeout: 8000
    });
    const imgUrl =
      data.pictures?.[0]?.secure_url || data.thumbnail?.replace('-I.jpg', '-O.jpg');
    return {
      loja: 'Mercado Livre',
      titulo: data.title || '',
      precoOriginal: data.original_price
        ? Number(data.original_price).toFixed(2).replace('.', ',')
        : '',
      precoOferta: data.price
        ? Number(data.price).toFixed(2).replace('.', ',')
        : '',
      imagemUrl: imgUrl || '',
      linkAfiliado: url
    };
  }
  return null;
}

// Chamada assinada para GraphQL API de Afiliados da Shopee
async function chamarShopeeGraphQL(query) {
  const appId = String(process.env.SHOPEE_APP_ID || '').replace(/\D/g, '');
  const secret = String(process.env.SHOPEE_SECRET || '').trim();
  if (!appId || !secret) return null;

  const payload = JSON.stringify({ query });
  const timestamp = Math.floor(Date.now() / 1000);
  const factor = `${appId}${timestamp}${payload}${secret}`;
  const signature = crypto.createHash('sha256').update(factor).digest('hex');

  const resp = await axios.post(
    'https://open-api.affiliate.shopee.com.br/graphql',
    payload,
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `SHA256 Credential=${appId}, Timestamp=${timestamp}, Signature=${signature}`
      },
      timeout: 10000
    }
  );
  return resp.data;
}

// Extrai shopId + itemId de qualquer URL / HTML da Shopee
function extrairIdsShopee(finalUrl, html = '') {
  const candidatos = [finalUrl, html.slice(0, 80000)];
  const patterns = [
    /i\.(\d+)\.(\d+)/i,
    /product\/(\d+)\/(\d+)/i,
    /-i\.(\d+)\.(\d+)/i,
    /shopid[=:](\d+).*?itemid[=:](\d+)/i,
    /"shopid"\s*:\s*(\d+).*?"itemid"\s*:\s*(\d+)/i,
    /"itemid"\s*:\s*(\d+).*?"shopid"\s*:\s*(\d+)/i
  ];

  for (const texto of candidatos) {
    if (!texto) continue;
    for (const re of patterns) {
      const m = texto.match(re);
      if (m) {
        // Alguns patterns trocam a ordem; itemId costuma ser o segundo grupo longo
        let shop = m[1];
        let item = m[2];
        // Se o segundo grupo for menor e o primeiro parecer item, troca
        if (String(item).length < 5 && String(shop).length >= 5) {
          [shop, item] = [item, shop];
        }
        const itemIdLimpo = String(item).replace(/\D/g, '');
        const shopIdLimpo = String(shop).replace(/\D/g, '');
        if (itemIdLimpo.length >= 5) {
          return { shopId: shopIdLimpo, itemId: itemIdLimpo };
        }
      }
    }
  }

  // Último recurso: itemId isolado em meta / JSON
  const itemOnly =
    (html && html.match(/"itemid"\s*:\s*(\d{5,})/i)) ||
    (finalUrl && finalUrl.match(/[?&]itemid=(\d{5,})/i));
  if (itemOnly) {
    return { shopId: '', itemId: itemOnly[1] };
  }
  return { shopId: '', itemId: '' };
}

// 2. Extração Shopee + Conversão para Link Curto de Afiliado
async function extrairShopee(finalUrl, html) {
  const { itemId: itemIdLimpo, shopId } = extrairIdsShopee(finalUrl, html);

  let titulo = '';
  let precoOriginal = '';
  let precoOferta = '';
  let imagemUrl = '';
  let linkAfiliado = '';

  if (itemIdLimpo) {
    try {
      const queryProd = `query { productOfferV2(itemId: ${Number(itemIdLimpo)}) { nodes { productName imageUrl priceMin priceMax offerLink } } }`;
      const dataProd = await chamarShopeeGraphQL(queryProd);
      const node = dataProd?.data?.productOfferV2?.nodes?.[0];
      if (node) {
        titulo = node.productName || '';
        precoOriginal = node.priceMax
          ? Number(node.priceMax).toFixed(2).replace('.', ',')
          : '';
        precoOferta = node.priceMin
          ? Number(node.priceMin).toFixed(2).replace('.', ',')
          : '';
        imagemUrl = node.imageUrl || '';
        linkAfiliado = node.offerLink || '';
      }
    } catch (err) {
      console.error('Erro productOfferV2:', err.response?.data || err.message);
    }
  }

  // Gera link curto oficial de afiliado (mesmo se o link de entrada já for curto)
  try {
    // Prefere URL limpa do produto (sem query de tracking)
    let urlParaConverter = finalUrl.split('?')[0];
    if (shopId && itemIdLimpo) {
      urlParaConverter = `https://shopee.com.br/product/${shopId}/${itemIdLimpo}`;
    } else if (itemIdLimpo && /i\.\d+\.\d+/i.test(finalUrl)) {
      urlParaConverter = finalUrl.split('?')[0];
    }
    // Só chama a API se houver credenciais; senão mantém o que já tiver
    const queryShort = `mutation { generateShortLink(input: { originUrl: "${urlParaConverter}", subIds: ["shopeebraz"] }) { shortLink } }`;
    const dataShort = await chamarShopeeGraphQL(queryShort);
    const shortLink = dataShort?.data?.generateShortLink?.shortLink;
    if (shortLink) {
      linkAfiliado = shortLink;
    }
  } catch (err) {
    console.error('Erro generateShortLink:', err.response?.data || err.message);
  }

  // Fallback HTML caso a API não retorne título/imagem/preço
  // (comum quando o link já é curto e as credenciais GraphQL não estão configuradas)
  if (!titulo || !imagemUrl || !precoOferta) {
    const $ = cheerio.load(html || '');
    if (!titulo) {
      titulo =
        $('meta[property="og:title"]')
          .attr('content')
          ?.replace(/\s*\|\s*Shopee Brasil.*/i, '')
          ?.replace(/\s*-\s*Shopee.*/i, '')
          ?.trim() ||
        $('meta[name="twitter:title"]').attr('content') ||
        $('title').text().replace(/\s*\|\s*Shopee.*/i, '').trim() ||
        '';
    }
    if (!imagemUrl) {
      imagemUrl =
        $('meta[property="og:image"]').attr('content') ||
        $('meta[name="twitter:image"]').attr('content') ||
        $('meta[itemprop="image"]').attr('content') ||
        '';
      // Algumas páginas usam // ou http
      if (imagemUrl.startsWith('//')) imagemUrl = 'https:' + imagemUrl;
    }
    if (!precoOferta) {
      const desc =
        $('meta[property="og:description"]').attr('content') ||
        $('meta[name="description"]').attr('content') ||
        '';
      const precoMatch =
        desc.match(/R\$\s*([\d.,]+)/) ||
        html.match(/"price"\s*:\s*([\d.]+)/i) ||
        html.match(/"price_min"\s*:\s*([\d.]+)/i);
      if (precoMatch) {
        const raw = precoMatch[1].replace(',', '.');
        const num = Number(raw);
        if (!Number.isNaN(num) && num > 0) {
          precoOferta = num.toFixed(2).replace('.', ',');
        } else {
          precoOferta = precoMatch[1];
        }
      }
    }
    if (!precoOriginal) {
      const m =
        html.match(/"price_max"\s*:\s*([\d.]+)/i) ||
        html.match(/"price_before_discount"\s*:\s*([\d.]+)/i);
      if (m) {
        const num = Number(m[1]);
        if (!Number.isNaN(num) && num > 0) {
          precoOriginal = num.toFixed(2).replace('.', ',');
        }
      }
    }
  }

  // Se ainda não tiver link afiliado, devolve a URL final limpa
  if (!linkAfiliado) {
    linkAfiliado = finalUrl;
  }

  return {
    loja: 'Shopee',
    titulo,
    precoOriginal,
    precoOferta,
    imagemUrl,
    linkAfiliado
  };
}

// 3. Extração Magalu
async function extrairMagalu(url, html) {
  const $ = cheerio.load(html);
  let titulo =
    $('meta[property="og:title"]').attr('content') ||
    $('h1').first().text().trim() ||
    '';
  let imagemUrl = $('meta[property="og:image"]').attr('content') || '';
  let precoOferta = '';
  let precoOriginal = '';

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const json = JSON.parse($(el).html());
      const prod = Array.isArray(json)
        ? json.find((i) => i['@type'] === 'Product')
        : json['@type'] === 'Product'
        ? json
        : null;
      if (prod) {
        if (prod.name) titulo = prod.name;
        if (prod.image)
          imagemUrl = Array.isArray(prod.image) ? prod.image[0] : prod.image;
        const offer = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers;
        if (offer?.price) {
          precoOferta = Number(offer.price).toFixed(2).replace('.', ',');
        }
      }
    } catch (_) {}
  });

  return {
    loja: 'Magalu',
    titulo: titulo.replace(/\s*-\s*Magazine Luiza.*/i, '').trim(),
    precoOriginal,
    precoOferta,
    imagemUrl,
    linkAfiliado: url
  };
}

// Processa um único link
async function processarLinkUnico(url) {
  const urlEntrada = String(url).trim();
  const { finalUrl, html } = await resolverUrlFinal(urlEntrada);
  const urlLower = (finalUrl || urlEntrada).toLowerCase();
  const entradaLower = urlEntrada.toLowerCase();

  let dados = null;
  const isShopee =
    urlLower.includes('shopee') ||
    entradaLower.includes('shopee') ||
    entradaLower.includes('s.shopee') ||
    entradaLower.includes('shp.ee') ||
    entradaLower.includes('an_redir');

  if (urlLower.includes('mercadolivre') || urlLower.includes('mercadolibre')) {
    dados = await extrairMercadoLivre(finalUrl, html);
  } else if (isShopee) {
    dados = await extrairShopee(finalUrl || urlEntrada, html);
  } else if (urlLower.includes('magalu') || urlLower.includes('magazine')) {
    dados = await extrairMagalu(finalUrl, html);
  }

  if (!dados) {
    const $ = cheerio.load(html || '');
    dados = {
      loja: 'Oferta',
      titulo: $('meta[property="og:title"]').attr('content') || '',
      precoOriginal: '',
      precoOferta: '',
      imagemUrl: $('meta[property="og:image"]').attr('content') || '',
      linkAfiliado: urlEntrada
    };
  }

  // Se a imagem veio relativa ou protocol-relative
  if (dados.imagemUrl && dados.imagemUrl.startsWith('//')) {
    dados.imagemUrl = 'https:' + dados.imagemUrl;
  }

  const imagemBase64 = await baixarImagemBase64(dados.imagemUrl);

  return {
    sucesso: true,
    urlOriginal: urlEntrada,
    loja: dados.loja,
    titulo: dados.titulo || '',
    precoOriginal: dados.precoOriginal || '',
    precoOferta: dados.precoOferta || '',
    linkAfiliado: dados.linkAfiliado || urlEntrada,
    imagemBase64
  };
}

// Rota individual
app.post('/api/extrair', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ erro: 'Envie uma URL válida.' });

  try {
    const resultado = await processarLinkUnico(url);
    return res.json(resultado);
  } catch (err) {
    return res
      .status(500)
      .json({ erro: 'Falha ao processar link.', detalhe: err.message });
  }
});

// Rota em massa (até 20 links)
app.post('/api/extrair-lote', async (req, res) => {
  const { urls } = req.body;
  if (!Array.isArray(urls) || urls.length === 0) {
    return res.status(400).json({ erro: 'Envie uma lista de links válida.' });
  }

  const listaLimpa = urls
    .map((u) => String(u).trim())
    .filter((u) => u.startsWith('http'))
    .slice(0, 20);

  const resultados = [];
  for (const url of listaLimpa) {
    try {
      const item = await processarLinkUnico(url);
      resultados.push(item);
    } catch (err) {
      resultados.push({
        sucesso: false,
        urlOriginal: url,
        erro: err.message
      });
    }
  }

  return res.json({ sucesso: true, itens: resultados });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () =>
  console.log(`Servidor Achadinhos Shopeebraz rodando na porta ${PORT}`)
);
