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
    const cleanUrl = imageUrl.startsWith('//') ? 'https:' + imageUrl : imageUrl;
    const response = await axios.get(cleanUrl, {
      responseType: 'arraybuffer',
      headers: HEADERS_NAVEGADOR,
      timeout: 10000
    });
    const contentType = response.headers['content-type'] || 'image/jpeg';
    const base64 = Buffer.from(response.data, 'binary').toString('base64');
    return `data:${contentType};base64,${base64}`;
  } catch (err) {
    console.error('Erro ao baixar imagem:', err.message);
    return null;
  }
}

// Resolve redirecionamentos de links curtos
async function resolverUrlFinal(url) {
  try {
    const resp = await axios.get(url, {
      headers: HEADERS_NAVEGADOR,
      maxRedirects: 10,
      timeout: 10000
    });
    return {
      finalUrl: resp.request?.res?.responseUrl || url,
      html: typeof resp.data === 'string' ? resp.data : ''
    };
  } catch (err) {
    const redirectUrl = err.response?.headers?.location || url;
    return { finalUrl: redirectUrl, html: '' };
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

// 2. Extração Shopee + Conversão para Link Curto de Afiliado
async function extrairShopee(finalUrl, html) {
  const matchIds =
    finalUrl.match(/i\.(\d+)\.(\d+)/) ||
    finalUrl.match(/product\/(\d+)\/(\d+)/) ||
    finalUrl.match(/-i\.(\d+)\.(\d+)/);

  const itemIdLimpo = matchIds ? String(matchIds[2]).replace(/\D/g, '') : '';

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

  // Gera link curto oficial de afiliado
  try {
    const urlLimpa = finalUrl.split('?')[0];
    const queryShort = `mutation { generateShortLink(input: { originUrl: "${urlLimpa}", subIds: ["shopeebraz"] }) { shortLink } }`;
    const dataShort = await chamarShopeeGraphQL(queryShort);
    const shortLink = dataShort?.data?.generateShortLink?.shortLink;
    if (shortLink) {
      linkAfiliado = shortLink;
    }
  } catch (err) {
    console.error('Erro generateShortLink:', err.response?.data || err.message);
  }

  // Fallback HTML caso não venha tudo da API
  if (!titulo || !imagemUrl) {
    const $ = cheerio.load(html);
    if (!titulo) {
      titulo =
        $('meta[property="og:title"]')
          .attr('content')
          ?.replace(/\s*\|\s*Shopee Brasil.*/i, '') || '';
    }
    if (!imagemUrl) {
      imagemUrl = $('meta[property="og:image"]').attr('content') || '';
    }
    if (!precoOferta) {
      const desc = $('meta[property="og:description"]').attr('content') || '';
      const precoMatch = desc.match(/R\$\s*([\d.,]+)/);
      if (precoMatch) precoOferta = precoMatch[1];
    }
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
  const { finalUrl, html } = await resolverUrlFinal(url);
  const urlLower = finalUrl.toLowerCase();

  let dados = null;
  if (urlLower.includes('mercadolivre') || urlLower.includes('mercadolibre')) {
    dados = await extrairMercadoLivre(finalUrl, html);
  } else if (urlLower.includes('shopee')) {
    dados = await extrairShopee(finalUrl, html);
  } else if (urlLower.includes('magalu') || urlLower.includes('magazine')) {
    dados = await extrairMagalu(finalUrl, html);
  }

  if (!dados) {
    const $ = cheerio.load(html);
    dados = {
      loja: 'Oferta',
      titulo: $('meta[property="og:title"]').attr('content') || '',
      precoOriginal: '',
      precoOferta: '',
      imagemUrl: $('meta[property="og:image"]').attr('content') || '',
      linkAfiliado: url
    };
  }

  const imagemBase64 = await baixarImagemBase64(dados.imagemUrl);

  return {
    sucesso: true,
    urlOriginal: url,
    loja: dados.loja,
    titulo: dados.titulo,
    precoOriginal: dados.precoOriginal,
    precoOferta: dados.precoOferta,
    linkAfiliado: dados.linkAfiliado || url,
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
