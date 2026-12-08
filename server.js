const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const crypto = require('crypto');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Chaves opcionais da API de Afiliados Shopee (Configure no painel Environment do Render)
const SHOPEE_APP_ID = process.env.SHOPEE_APP_ID || '';
const SHOPEE_SECRET = process.env.SHOPEE_SECRET || '';

const HEADERS_NAVEGADOR = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
};

// Converte URL de imagem externa para Base64 no servidor (evita bloqueio CORS no Canvas)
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

// 1. Extração Oficial Mercado Livre
async function extrairMercadoLivre(url, html) {
  const matchId = url.match(/MLB-?(\d+)/i) || html.match(/MLB-?(\d+)/i);
  if (matchId) {
    const itemId = `MLB${matchId[1]}`;
    const { data } = await axios.get(`https://api.mercadolibre.com/items/${itemId}`, { timeout: 8000 });
    const imgUrl = data.pictures?.[0]?.secure_url || data.thumbnail?.replace('-I.jpg', '-O.jpg');
    return {
      loja: 'Mercado Livre',
      titulo: data.title,
      precoOriginal: data.original_price ? Number(data.original_price).toFixed(2).replace('.', ',') : '',
      precoOferta: data.price ? Number(data.price).toFixed(2).replace('.', ',') : '',
      imagemUrl: imgUrl
    };
  }
  return null;
}

// 2. Extração Shopee (Via Open API de Afiliados ou Fallback OpenGraph)
async function extrairShopee(finalUrl, html) {
  // Extrai shopId e itemId da URL (padrão i.12345.67890 ou product/12345/67890)
  const matchIds = finalUrl.match(/i\.(\d+)\.(\d+)/) || finalUrl.match(/product\/(\d+)\/(\d+)/);

  // Se as chaves de afiliado estiverem configuradas no Render, usa a API Oficial (Zero bloqueio)
  if (SHOPEE_APP_ID && SHOPEE_SECRET && matchIds) {
    const itemId = Number(matchIds[2]);
    const query = `query { productOfferV2(itemId: ${itemId}) { nodes { productName imageUrl priceMin priceMax offerLink } } }`;
    const payload = JSON.stringify({ query });
    const timestamp = Math.floor(Date.now() / 1000);
    const factor = `${SHOPEE_APP_ID}${timestamp}${payload}${SHOPEE_SECRET}`;
    const signature = crypto.createHash('sha256').update(factor).digest('hex');

    try {
      const resp = await axios.post('https://open-api.affiliate.shopee.com.br/graphql', payload, {
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `SHA256 Credential=${SHOPEE_APP_ID}, Timestamp=${timestamp}, Signature=${signature}`
        }
      });
      const node = resp.data?.data?.productOfferV2?.nodes?.[0];
      if (node) {
        return {
          loja: 'Shopee',
          titulo: node.productName,
          precoOriginal: node.priceMax ? Number(node.priceMax).toFixed(2).replace('.', ',') : '',
          precoOferta: node.priceMin ? Number(node.priceMin).toFixed(2).replace('.', ',') : '',
          imagemUrl: node.imageUrl
        };
      }
    } catch (e) {
      console.error('Fallback Shopee OpenGraph:', e.message);
    }
  }

  // Fallback via HTML / Meta Tags
  const $ = cheerio.load(html);
  const titulo = $('meta[property="og:title"]').attr('content')?.replace(/\s*\|\s*Shopee Brasil.*/i, '') || '';
  const imagemUrl = $('meta[property="og:image"]').attr('content') || '';
  const desc = $('meta[property="og:description"]').attr('content') || '';
  const precoMatch = desc.match(/R\$\s*([\d.,]+)/);

  return {
    loja: 'Shopee',
    titulo,
    precoOriginal: '',
    precoOferta: precoMatch ? precoMatch[1] : '',
    imagemUrl
  };
}

// 3. Extração Magalu (JSON-LD + OpenGraph)
async function extrairMagalu(html) {
  const $ = cheerio.load(html);
  let titulo = $('meta[property="og:title"]').attr('content') || $('h1').first().text().trim();
  let imagemUrl = $('meta[property="og:image"]').attr('content') || '';
  let precoOferta = '';
  let precoOriginal = '';

  $('script[type="application/ld+json"]').each((_, el) => {
    try {
      const json = JSON.parse($(el).html());
      const prod = Array.isArray(json) ? json.find(i => i['@type'] === 'Product') : (json['@type'] === 'Product' ? json : null);
      if (prod) {
        if (prod.name) titulo = prod.name;
        if (prod.image) imagemUrl = Array.isArray(prod.image) ? prod.image[0] : prod.image;
        const offer = Array.isArray(prod.offers) ? prod.offers[0] : prod.offers;
        if (offer?.price) precoOferta = Number(offer.price).toFixed(2).replace('.', ',');
      }
    } catch (_) {}
  });

  return {
    loja: 'Magalu',
    titulo: titulo.replace(/\s*-\s*Magazine Luiza.*/i, '').trim(),
    precoOriginal,
    precoOferta,
    imagemUrl
  };
}

// Rota Principal de Extração
app.post('/api/extrair', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ erro: 'Envie uma URL válida.' });

  try {
    const { finalUrl, html } = await resolverUrlFinal(url);
    const urlLower = finalUrl.toLowerCase();

    let dados = null;
    if (urlLower.includes('mercadolivre') || urlLower.includes('mercadolibre')) {
      dados = await extrairMercadoLivre(finalUrl, html);
    } else if (urlLower.includes('shopee')) {
      dados = await extrairShopee(finalUrl, html);
    } else if (urlLower.includes('magalu') || urlLower.includes('magazine')) {
      dados = await extrairMagalu(html);
    }

    if (!dados) {
      const $ = cheerio.load(html);
      dados = {
        loja: 'Oferta',
        titulo: $('meta[property="og:title"]').attr('content') || '',
        precoOriginal: '',
        precoOferta: '',
        imagemUrl: $('meta[property="og:image"]').attr('content') || ''
      };
    }

    // Baixa e converte a imagem para Base64 direto no servidor
    const imagemBase64 = await baixarImagemBase64(dados.imagemUrl);

    return res.json({
      sucesso: true,
      loja: dados.loja,
      titulo: dados.titulo,
      precoOriginal: dados.precoOriginal,
      precoOferta: dados.precoOferta,
      imagemBase64
    });
  } catch (err) {
    return res.status(500).json({ erro: 'Falha ao processar link.', detalhe: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Servidor Achadinhos Shopeebraz rodando na porta ${PORT}`));