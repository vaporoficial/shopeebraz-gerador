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

// Segue redirects manualmente para sempre obter a URL final real
async function seguirRedirects(startUrl, maxHops = 10) {
  let current = startUrl;
  let html = '';
  let lastResponseUrl = startUrl;

  for (let i = 0; i < maxHops; i++) {
    try {
      const resp = await axios.get(current, {
        headers: HEADERS_NAVEGADOR,
        maxRedirects: 0, // manual
        timeout: 12000,
        validateStatus: () => true
      });

      const status = resp.status;
      const location = resp.headers?.location || resp.headers?.Location;

      if (status >= 300 && status < 400 && location) {
        const next = location.startsWith('http')
          ? location
          : new URL(location, current).href;
        current = next;
        lastResponseUrl = next;
        continue;
      }

      html = typeof resp.data === 'string' ? resp.data : '';
      // responseUrl quando axios segue internamente (aqui maxRedirects=0)
      lastResponseUrl =
        resp.request?.res?.responseUrl ||
        resp.request?.responseURL ||
        current;
      return { finalUrl: lastResponseUrl, html };
    } catch (err) {
      const location = err.response?.headers?.location;
      if (location) {
        current = location.startsWith('http')
          ? location
          : new URL(location, current).href;
        lastResponseUrl = current;
        continue;
      }
      return {
        finalUrl: lastResponseUrl || current,
        html: typeof err.response?.data === 'string' ? err.response.data : ''
      };
    }
  }
  return { finalUrl: lastResponseUrl || current, html };
}

// Resolve redirecionamentos de links curtos (inclui s.shopee.com.br / shp.ee)
async function resolverUrlFinal(url) {
  // 1) Se já vier origin_link na própria URL (link de afiliado), usa direto
  const originFromQuery = extrairOriginLinkShopee(url);
  if (originFromQuery && /shopee\.com\.br|shopee\.br/i.test(originFromQuery)) {
    return seguirRedirects(originFromQuery);
  }

  // 2) Segue redirects (s.shopee.com.br → opaanlp/shop/item ou produto)
  let { finalUrl, html } = await seguirRedirects(url);

  // 3) Se ainda for encurtador, tenta achar origin no HTML
  if (/s\.shopee\.com\.br|shp\.ee|an_redir/i.test(finalUrl) && html) {
    const m =
      html.match(/origin_link=([^&"']+)/i) ||
      html.match(/"originUrl"\s*:\s*"([^"]+)"/i) ||
      html.match(/window\.location\s*=\s*["']([^"']+)["']/i);
    if (m) {
      const decoded = decodeURIComponent(m[1].replace(/\\u0026/g, '&'));
      if (/shopee\.com\.br/i.test(decoded)) {
        return seguirRedirects(decoded);
      }
    }
  }

  // 4) Se caiu em opaanlp ou product, busca HTML completo da página do produto
  if (/opaanlp\/\d+\/\d+|product\/\d+\/\d+|i\.\d+\.\d+/i.test(finalUrl) && !html) {
    try {
      const resp = await axios.get(finalUrl, {
        headers: HEADERS_NAVEGADOR,
        maxRedirects: 5,
        timeout: 12000
      });
      html = typeof resp.data === 'string' ? resp.data : '';
      finalUrl = resp.request?.res?.responseUrl || finalUrl;
    } catch (_) {}
  }

  return { finalUrl, html };
}

// 1. Extração Mercado Livre (item clássico MLB-123 e catálogo /p/MLB123)
async function extrairMercadoLivre(url, html = '') {
  const headers = {
    ...HEADERS_NAVEGADOR,
    Accept: 'application/json',
    Origin: 'https://www.mercadolivre.com.br',
    Referer: 'https://www.mercadolivre.com.br/'
  };

  // Aceita /p/MLB34162507, /MLB-123456, MLB123456 etc.
  const matchId =
    url.match(/\/p\/(MLB-?\d+)/i) ||
    url.match(/\b(MLB-?\d{6,})\b/i) ||
    (html && html.match(/\b(MLB-?\d{6,})\b/i));

  if (!matchId) return null;

  const rawId = matchId[1].replace(/-/g, '').toUpperCase();
  const mlbId = rawId.startsWith('MLB') ? rawId : `MLB${rawId}`;

  // Helper para formatar resposta de um item
  const fromItem = (data) => {
    if (!data || data.error || data.status === 404) return null;
    const imgUrl =
      data.pictures?.[0]?.secure_url ||
      data.pictures?.[0]?.url ||
      (data.thumbnail ? String(data.thumbnail).replace('-I.jpg', '-O.jpg') : '');
    return {
      loja: 'Mercado Livre',
      titulo: data.title || data.name || '',
      precoOriginal: data.original_price
        ? Number(data.original_price).toFixed(2).replace('.', ',')
        : '',
      precoOferta: data.price != null
        ? Number(data.price).toFixed(2).replace('.', ',')
        : '',
      imagemUrl: imgUrl || '',
      linkAfiliado: url
    };
  };

  // 1) Página de catálogo /p/MLB... → products API
  if (/\/p\/MLB/i.test(url) || true) {
    try {
      const { data: prod } = await axios.get(
        `https://api.mercadolibre.com/products/${mlbId}`,
        { timeout: 10000, headers }
      );
      if (prod && (prod.name || prod.id)) {
        let precoOferta = '';
        let precoOriginal = '';
        let imagemUrl = '';
        let titulo = prod.name || '';

        // Imagem do produto
        if (Array.isArray(prod.pictures) && prod.pictures.length) {
          imagemUrl =
            prod.pictures[0].url ||
            prod.pictures[0].secure_url ||
            '';
        }
        if (!imagemUrl && prod.thumbnail) imagemUrl = prod.thumbnail;

        // Preço: buy_box_winner ou primeiro item
        const winnerId =
          prod.buy_box_winner?.item_id ||
          prod.buy_box_winner?.id ||
          (Array.isArray(prod.buy_box_winner)
            ? prod.buy_box_winner[0]?.item_id
            : null);

        if (winnerId) {
          try {
            const { data: item } = await axios.get(
              `https://api.mercadolibre.com/items/${winnerId}`,
              { timeout: 8000, headers }
            );
            const itemData = fromItem(item);
            if (itemData) {
              return {
                ...itemData,
                titulo: itemData.titulo || titulo,
                imagemUrl: itemData.imagemUrl || imagemUrl,
                linkAfiliado: url
              };
            }
          } catch (_) {}
        }

        // Fallback: preço direto no product
        if (prod.buy_box_winner?.price != null) {
          precoOferta = Number(prod.buy_box_winner.price)
            .toFixed(2)
            .replace('.', ',');
        } else if (prod.price != null) {
          precoOferta = Number(prod.price).toFixed(2).replace('.', ',');
        }
        if (prod.buy_box_winner?.original_price != null) {
          precoOriginal = Number(prod.buy_box_winner.original_price)
            .toFixed(2)
            .replace('.', ',');
        }

        if (titulo || imagemUrl || precoOferta) {
          return {
            loja: 'Mercado Livre',
            titulo,
            precoOriginal,
            precoOferta,
            imagemUrl,
            linkAfiliado: url
          };
        }
      }
    } catch (err) {
      console.error('ML products API:', err.response?.status || err.message);
    }
  }

  // 2) Item clássico /items/MLB...
  try {
    const { data } = await axios.get(
      `https://api.mercadolibre.com/items/${mlbId}`,
      { timeout: 10000, headers }
    );
    const itemData = fromItem(data);
    if (itemData) return itemData;
  } catch (err) {
    console.error('ML items API:', err.response?.status || err.message);
  }

  // 3) Fallback HTML (og tags) — útil se a API bloquear o IP do servidor
  try {
    const $ = cheerio.load(html || '');
    let titulo =
      $('meta[property="og:title"]').attr('content') ||
      $('meta[name="twitter:title"]').attr('content') ||
      $('h1').first().text().trim() ||
      '';
    let imagemUrl =
      $('meta[property="og:image"]').attr('content') ||
      $('meta[name="twitter:image"]').attr('content') ||
      '';
    let precoOferta = '';
    const desc =
      $('meta[property="og:description"]').attr('content') ||
      $('meta[name="description"]').attr('content') ||
      '';
    const precoMatch = desc.match(/R\$\s*([\d.,]+)/);
    if (precoMatch) precoOferta = precoMatch[1];

    // JSON-LD
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const json = JSON.parse($(el).html());
        const nodes = Array.isArray(json) ? json : [json];
        for (const node of nodes) {
          if (node['@type'] === 'Product' || node['@type'] === 'ProductGroup') {
            if (node.name) titulo = node.name;
            if (node.image) {
              imagemUrl = Array.isArray(node.image) ? node.image[0] : node.image;
            }
            const offer = Array.isArray(node.offers)
              ? node.offers[0]
              : node.offers;
            if (offer?.price != null) {
              precoOferta = Number(offer.price).toFixed(2).replace('.', ',');
            }
          }
        }
      } catch (_) {}
    });

    if (titulo || imagemUrl || precoOferta) {
      return {
        loja: 'Mercado Livre',
        titulo: titulo.replace(/\s*[|\-]\s*Mercado Livre.*/i, '').trim(),
        precoOriginal: '',
        precoOferta,
        imagemUrl,
        linkAfiliado: url
      };
    }
  } catch (_) {}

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
  const candidatos = [finalUrl || '', (html || '').slice(0, 120000)];
  // Ordem importa: formatos mais específicos primeiro
  // opaanlp/SHOP/ITEM é o destino típico de s.shopee.com.br
  const patterns = [
    /opaanlp\/(\d+)\/(\d+)/i,
    /i\.(\d+)\.(\d+)/i,
    /product\/(\d+)\/(\d+)/i,
    /-i\.(\d+)\.(\d+)/i,
    /\/(\d{6,})\/(\d{6,})(?:\?|$)/,
    /shopid[=:](\d+).*?itemid[=:](\d+)/i,
    /"shopid"\s*:\s*(\d+)[\s\S]{0,80}?"itemid"\s*:\s*(\d+)/i,
    /"itemid"\s*:\s*(\d+)[\s\S]{0,80}?"shopid"\s*:\s*(\d+)/i
  ];

  for (const texto of candidatos) {
    if (!texto) continue;
    for (const re of patterns) {
      const m = texto.match(re);
      if (m) {
        let shop = m[1];
        let item = m[2];
        // Pattern itemid/shopid invertido
        if (/itemid/i.test(re.source) && /shopid/i.test(re.source) && re.source.indexOf('itemid') < re.source.indexOf('shopid')) {
          // já está item, shop no pattern "itemid"...shopid — não usado nos atuais
        }
        // Se o "shop" parece item (muito longo) e item parece shop, mantém ordem padrão shop.item
        const itemIdLimpo = String(item).replace(/\D/g, '');
        const shopIdLimpo = String(shop).replace(/\D/g, '');
        if (itemIdLimpo.length >= 5) {
          return { shopId: shopIdLimpo, itemId: itemIdLimpo };
        }
      }
    }
  }

  // Último recurso: itemId isolado
  const itemOnly =
    (html && html.match(/"item_id"\s*:\s*(\d{5,})/i)) ||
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
  let { finalUrl, html } = await resolverUrlFinal(urlEntrada);
  finalUrl = finalUrl || urlEntrada;
  const urlLower = finalUrl.toLowerCase();
  const entradaLower = urlEntrada.toLowerCase();

  let dados = null;
  const isShopee =
    urlLower.includes('shopee') ||
    entradaLower.includes('shopee') ||
    entradaLower.includes('s.shopee') ||
    entradaLower.includes('shp.ee') ||
    entradaLower.includes('an_redir');
  const isML =
    urlLower.includes('mercadolivre') ||
    urlLower.includes('mercadolibre') ||
    entradaLower.includes('mercadolivre') ||
    entradaLower.includes('mercadolibre') ||
    /\/p\/MLB/i.test(urlEntrada) ||
    /\bMLB-?\d{6,}\b/i.test(urlEntrada);
  const isMagalu =
    urlLower.includes('magalu') ||
    urlLower.includes('magazine') ||
    entradaLower.includes('magalu') ||
    entradaLower.includes('magazine');

  // Garante HTML da página quando ainda estiver vazio (ex.: link direto de produto)
  if (!html && (isML || isMagalu || isShopee)) {
    try {
      const resp = await axios.get(finalUrl, {
        headers: HEADERS_NAVEGADOR,
        maxRedirects: 8,
        timeout: 12000,
        validateStatus: (s) => s >= 200 && s < 400
      });
      html = typeof resp.data === 'string' ? resp.data : '';
      finalUrl = resp.request?.res?.responseUrl || finalUrl;
    } catch (_) {}
  }

  if (isML) {
    dados = await extrairMercadoLivre(finalUrl, html);
  } else if (isShopee) {
    dados = await extrairShopee(finalUrl, html);
  } else if (isMagalu) {
    dados = await extrairMagalu(finalUrl, html);
  }

  if (!dados) {
    const $ = cheerio.load(html || '');
    dados = {
      loja: isML ? 'Mercado Livre' : isShopee ? 'Shopee' : isMagalu ? 'Magalu' : 'Oferta',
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
