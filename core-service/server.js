// Servicio principal: consulta el catálogo y procesa pedidos autenticados.
require("dotenv").config();

const express = require("express");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");

const PORT = Number(process.env.PORT || 3001);
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

if (!DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required");
}
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  throw new Error("JWT_SECRET environment variable must be at least 32 characters");
}
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port");
}

const pool = new Pool({ connectionString: DATABASE_URL });
const app = express();

app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    return res.json({ status: "ok", database: "connected" });
  } catch (error) {
    console.error("Database health check failed:", error);
    return res.status(503).json({ status: "unavailable", database: "disconnected" });
  }
});

app.get("/catalog/articles", async (_req, res) => {
  const result = await pool.query(
    `SELECT code AS "codigo", name AS "nombre", stock AS "stockDisponible",
            unit_price AS "precioUnitario"
     FROM articles
     ORDER BY name, code`,
  );
  return res.json({ articles: result.rows });
});

app.get("/catalog/recommendations", requireAuthentication, async (req, res) => {
  const result = await pool.query(
    `WITH user_history AS (
       SELECT DISTINCT article_code
       FROM orders
       WHERE user_id = $1
     ),
     similar_users AS (
       SELECT other_orders.user_id,
              COUNT(DISTINCT other_orders.article_code) AS shared_articles
       FROM orders AS user_orders
       JOIN orders AS other_orders
         ON other_orders.article_code = user_orders.article_code
        AND other_orders.user_id <> $1
       WHERE user_orders.user_id = $1
       GROUP BY other_orders.user_id
     ),
     collaborative_scores AS (
       SELECT other_orders.article_code,
              SUM(similar_users.shared_articles) AS score
       FROM similar_users
       JOIN (
         SELECT DISTINCT user_id, article_code
         FROM orders
       ) AS other_orders ON other_orders.user_id = similar_users.user_id
       WHERE NOT EXISTS (
         SELECT 1
         FROM user_history
         WHERE user_history.article_code = other_orders.article_code
       )
       GROUP BY other_orders.article_code
     ),
     popularity AS (
       SELECT article_code, SUM(quantity) AS units_sold
       FROM orders
       GROUP BY article_code
     )
     SELECT articles.code AS "codigo",
            articles.name AS "nombre",
            articles.stock AS "stockDisponible",
            articles.unit_price AS "precioUnitario",
            COALESCE(collaborative_scores.score, 0) AS "comprasSimilares",
            COALESCE(popularity.units_sold, 0) AS "ventasComunidad",
            CASE
              WHEN COALESCE(collaborative_scores.score, 0) > 0
                THEN 'Clientes con compras similares también eligieron este artículo'
              WHEN COALESCE(popularity.units_sold, 0) > 0
                THEN 'Uno de los artículos más comprados'
              ELSE 'Artículo disponible del catálogo'
            END AS "motivo"
     FROM articles
     LEFT JOIN collaborative_scores
       ON collaborative_scores.article_code = articles.code
     LEFT JOIN popularity
       ON popularity.article_code = articles.code
     WHERE articles.stock > 0
       AND NOT EXISTS (
         SELECT 1
         FROM user_history
         WHERE user_history.article_code = articles.code
       )
     ORDER BY COALESCE(collaborative_scores.score, 0) DESC,
              COALESCE(popularity.units_sold, 0) DESC,
              articles.name,
              articles.code`,
    [req.userId],
  );

  const fallbackArticles = result.rows.slice(0, 6);
  if (!GEMINI_API_KEY) {
    return res.json({
      articles: fallbackArticles,
      ia: { habilitada: false, motivo: "La IA no está configurada; se muestran recomendaciones locales" },
    });
  }

  const historyResult = await pool.query(
    `SELECT articles.code AS "codigo",
            articles.name AS "nombre",
            SUM(orders.quantity)::INTEGER AS "unidadesCompradas"
     FROM orders
     JOIN articles ON articles.code = orders.article_code
     WHERE orders.user_id = $1
     GROUP BY articles.code, articles.name
     ORDER BY SUM(orders.quantity) DESC, articles.name
     LIMIT 50`,
    [req.userId],
  );

  const aiArticles = await getGeminiRecommendations(
    result.rows,
    historyResult.rows,
    fallbackArticles,
  );

  return res.json({
    articles: aiArticles.articles,
    ia: aiArticles.ia,
  });
});

app.get("/catalog/articles/:code", async (req, res) => {
  const result = await pool.query(
    `SELECT code AS "codigo", name AS "nombre", stock AS "stockDisponible",
            unit_price AS "precioUnitario"
     FROM articles
     WHERE code = $1`,
    [req.params.code],
  );

  if (result.rowCount === 0) {
    return res.status(404).json({ error: "Artículo no encontrado" });
  }
  return res.json(result.rows[0]);
});

app.post("/orders", requireAuthentication, async (req, res) => {
  const { cliente, codigoArticulo, cantidad } = req.body || {};
  const customerName = typeof cliente === "string" ? cliente.trim() : "";
  const articleCode = typeof codigoArticulo === "string" ? codigoArticulo.trim() : "";
  const idempotencyKey = req.get("Idempotency-Key");

  if (
    !customerName ||
    customerName.length > 160 ||
    !articleCode ||
    articleCode.length > 64 ||
    !Number.isSafeInteger(cantidad) ||
    cantidad < 1 ||
    (idempotencyKey !== undefined && !/^[\x21-\x7E]{1,128}$/.test(idempotencyKey))
  ) {
    return res.status(400).json({
      error: "Datos inválidos: cliente, código de artículo y cantidad entera positiva son requeridos; Idempotency-Key, si se envía, debe tener entre 1 y 128 caracteres ASCII imprimibles sin espacios",
    });
  }

  const client = await pool.connect();
  let transactionOpen = false;

  try {
    await client.query("BEGIN");
    transactionOpen = true;

    if (idempotencyKey !== undefined) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [JSON.stringify([req.userId, idempotencyKey])],
      );

      const existingOrder = await client.query(
        `SELECT order_number, order_date, user_id, customer_name,
                article_code, quantity, unit_price, total_amount
         FROM orders
         WHERE user_id = $1 AND idempotency_key = $2`,
        [req.userId, idempotencyKey],
      );

      if (existingOrder.rowCount > 0) {
        await client.query("COMMIT");
        transactionOpen = false;
        const order = existingOrder.rows[0];
        if (
          order.customer_name !== customerName ||
          order.article_code !== articleCode ||
          order.quantity !== cantidad
        ) {
          return res.status(409).json({
            error: "La clave de idempotencia ya fue utilizada con otros datos",
          });
        }
        return res.status(201).json(formatOrder(order));
      }
    }

    const articleResult = await client.query(
      "SELECT code, stock FROM articles WHERE code = $1 FOR UPDATE",
      [articleCode],
    );
    if (articleResult.rowCount === 0) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return res.status(404).json({ error: "Artículo no encontrado" });
    }

    if (articleResult.rows[0].stock < cantidad) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return res.status(409).json({ error: "Stock insuficiente" });
    }

    const orderResult = await client.query(
      `INSERT INTO orders
         (user_id, customer_name, article_code, quantity, unit_price, total_amount,
          idempotency_key)
       SELECT $1, $2, code, $3, unit_price, unit_price * $6, $5
       FROM articles
       WHERE code = $4
       RETURNING order_number, order_date, user_id, customer_name,
                 article_code, quantity, unit_price, total_amount`,
      [req.userId, customerName, cantidad, articleCode, idempotencyKey || null, cantidad],
    );

    await client.query(
      "UPDATE articles SET stock = stock - $1 WHERE code = $2",
      [cantidad, articleCode],
    );
    await client.query("COMMIT");
    transactionOpen = false;

    const order = orderResult.rows[0];
    return res.status(201).json(formatOrder(order));
  } catch (error) {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Could not roll back order transaction:", rollbackError);
      }
    }
    throw error;
  } finally {
    client.release();
  }
});

function formatOrder(order) {
  return {
    numero: order.order_number,
    fecha: order.order_date,
    usuario: order.user_id,
    cliente: order.customer_name,
    codigoArticulo: order.article_code,
    cantidad: order.quantity,
    precioUnitarioHistorico: order.unit_price,
    importeTotal: order.total_amount,
  };
}

async function getGeminiRecommendations(candidates, purchaseHistory, fallback) {
  if (candidates.length === 0) {
    return {
      articles: [],
      ia: { habilitada: true, usada: false, motivo: "No hay candidatos disponibles" },
    };
  }

  const prompt = [
    "Eres un asistente de recomendaciones para una tienda escolar.",
    "Elige hasta seis artículos disponibles que recomendarías a esta persona.",
    "Basa la elección en su historial de compras y usa las compras similares y ventas de la comunidad como contexto adicional.",
    "No recomiendes artículos que aparecen en el historial.",
    "Elige únicamente artículos de ARTICULOS_DISPONIBLES; no inventes códigos, precios ni stock.",
    "No te limites a copiar el orden de entrada: selecciona los artículos más relevantes para esta persona.",
    "Devuelve exclusivamente JSON válido con este formato:",
    '{"articulos":[{"codigo":"ART-001","motivo":"Texto breve"}]}',
    `HISTORIAL_DE_COMPRAS=${JSON.stringify(purchaseHistory)}`,
    `ARTICULOS_DISPONIBLES=${JSON.stringify(candidates.map((article) => ({
      codigo: article.codigo,
      nombre: article.nombre,
      stockDisponible: article.stockDisponible,
      precioUnitario: article.precioUnitario,
      comprasSimilares: article.comprasSimilares,
      ventasComunidad: article.ventasComunidad,
    })))}`,
  ].join("\n");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 800,
            responseMimeType: "application/json",
          },
        }),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      const detail = await response.text();
      console.error("Gemini recommendation request failed:", response.status, detail);
      return {
        articles: fallback,
        ia: { habilitada: true, usada: false, motivo: "La IA no estuvo disponible; se muestran recomendaciones locales" },
      };
    }

    const payload = await response.json();
    const text = payload?.candidates?.[0]?.content?.parts?.[0]?.text;
    const parsed = parseGeminiJson(text);
    if (!parsed || !Array.isArray(parsed.articulos)) {
      return {
        articles: fallback,
        ia: { habilitada: true, usada: false, motivo: "La IA devolvió una respuesta no válida; se muestran recomendaciones locales" },
      };
    }

    const candidateByCode = new Map(
      candidates.map((article) => [String(article.codigo), article]),
    );
    const purchasedCodes = new Set(
      purchaseHistory.map((article) => String(article.codigo)),
    );
    const seen = new Set();
    const articles = parsed.articulos
      .map((item) => {
        const code = String(item?.codigo || "");
        const candidate = candidateByCode.get(code);
        if (!candidate || purchasedCodes.has(code) || seen.has(code)) {
          return null;
        }
        seen.add(code);
        return {
          codigo: candidate.codigo,
          nombre: candidate.nombre,
          stockDisponible: candidate.stockDisponible,
          precioUnitario: candidate.precioUnitario,
          motivo: typeof item.motivo === "string" && item.motivo.trim()
            ? item.motivo.trim().slice(0, 240)
            : candidate.motivo,
        };
      })
      .filter(Boolean)
      .slice(0, 6);

    if (articles.length === 0) {
      return {
        articles: fallback,
        ia: { habilitada: true, usada: false, motivo: "La IA no pudo validar los artículos; se muestran recomendaciones locales" },
      };
    }

    return {
      articles,
      ia: { habilitada: true, usada: true, modelo: GEMINI_MODEL },
    };
  } catch (error) {
    console.error("Gemini recommendation request error:", error);
    return {
      articles: fallback,
      ia: { habilitada: true, usada: false, motivo: "La IA no respondió; se muestran recomendaciones locales" },
    };
  } finally {
    clearTimeout(timeout);
  }
}

function parseGeminiJson(text) {
  if (typeof text !== "string") {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch (_error) {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) {
      return null;
    }
    try {
      return JSON.parse(match[0]);
    } catch (_secondError) {
      return null;
    }
  }
}

app.use((error, _req, res, _next) => {
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "El cuerpo de la solicitud debe ser JSON válido" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "El cuerpo de la solicitud supera el tamaño permitido" });
  }

  console.error(error);
  return res.status(500).json({ error: "Error interno del servidor" });
});

function requireAuthentication(req, res, next) {
  const [scheme, token, ...extra] = (req.get("authorization") || "").split(" ");
  if (scheme !== "Bearer" || !token || extra.length > 0) {
    return res.status(401).json({ error: "Se requiere un token Bearer" });
  }

  try {
    const claims = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    if (
      typeof claims.sub !== "string" ||
      !claims.sub ||
      claims.estado !== "activo" ||
      !["usuario", "administrador"].includes(claims.rol)
    ) {
      return res.status(401).json({ error: "Token inválido" });
    }
    req.userId = claims.sub;
    return next();
  } catch (_error) {
    return res.status(401).json({ error: "Token inválido o expirado" });
  }
}

async function start() {
  await pool.query("SELECT 1");
  const server = app.listen(PORT, () => {
    console.log(`Core service listening on port ${PORT}`);
  });

  const shutdown = () => {
    server.close(async (error) => {
      if (error) {
        console.error("Could not close the HTTP server cleanly:", error);
        process.exitCode = 1;
      }
      await pool.end();
    });
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

start().catch(async (error) => {
  console.error("Could not start core service:", error);
  await pool.end();
  process.exitCode = 1;
});
