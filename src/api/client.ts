import { connect } from "node:http2";
import { getCountryConfig } from "../config.js";
import type { RateLimiterPool } from "./rate-limiter.js";

const MAX_RETRIES = 2;
const INITIAL_BACKOFF_MS = 500;

interface HttpResult {
  status: number;
  statusText: string;
  body: string;
}

export class OlxApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string,
  ) {
    super(message);
    this.name = "OlxApiError";
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isServerError(): boolean {
    return this.status >= 500;
  }
}

export class OlxClient {
  constructor(private readonly rateLimiters: RateLimiterPool) {}

  async get<T>(
    path: string,
    country: string,
    params?: Record<string, string | number | undefined>,
  ): Promise<T> {
    const config = getCountryConfig(country);
    const url = new URL(`${config.baseUrl}${path}`);

    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const limiter = this.rateLimiters.get(country);
    await limiter.acquire();

    return this.fetchWithRetry<T>(url.toString());
  }

  /**
   * OLX odrzuca HTTP/1.1 (403), a HTTP/2 zwraca 200 — dlatego zamiast
   * `fetch` (undici, HTTP/1.1) idziemy przez `node:http2`.
   */
  private requestHttp2(urlString: string): Promise<HttpResult> {
    const url = new URL(urlString);
    return new Promise((resolve, reject) => {
      const client = connect(url.origin);
      let status = 0;
      let statusText = "";
      const chunks: Buffer[] = [];

      client.on("error", (err) => reject(err));
      const req = client.request({
        ":method": "GET",
        ":path": `${url.pathname}${url.search}`,
        "accept": "application/json",
        "user-agent": "OLX-MCP-Server/1.0",
        "accept-language": "pl-PL,pl;q=0.9",
      });

      req.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
        statusText = String(headers[":status"] ?? "");
      });
      req.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        client.close();
        resolve({ status, statusText, body: Buffer.concat(chunks).toString("utf8") });
      });
      req.on("error", (err) => {
        client.close();
        reject(err);
      });
      req.setTimeout(20_000, () => {
        req.close();
        client.close();
        reject(new Error("OLX API timeout"));
      });
      req.end();
    });
  }

  private async fetchWithRetry<T>(
    url: string,
    attempt = 0,
  ): Promise<T> {
    const response = await this.requestHttp2(url);

    if (response.status >= 200 && response.status < 300) {
      return JSON.parse(response.body) as T;
    }

    if (response.status >= 500 && attempt < MAX_RETRIES) {
      const backoff = INITIAL_BACKOFF_MS * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, backoff));
      return this.fetchWithRetry<T>(url, attempt + 1);
    }

    const body = response.body.slice(0, 200);
    throw new OlxApiError(
      `OLX API ${response.status}: ${response.statusText}${body ? ` — ${body}` : ""}`,
      response.status,
      url,
    );
  }
}
