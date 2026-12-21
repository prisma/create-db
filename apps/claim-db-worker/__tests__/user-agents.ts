/** User-Agent headers as the clients send them, and the family each one gets. */
export const USER_AGENTS = [
  [
    "gptbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.3; +https://openai.com/gptbot",
  ],
  [
    "oai-searchbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.3; +https://openai.com/searchbot",
  ],
  [
    "chatgpt-user",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  ],
  [
    "claudebot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  ],
  [
    "claude-searchbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)",
  ],
  [
    "claude-user",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +Claude-User@anthropic.com)",
  ],
  [
    "claude-code",
    "Claude-User (claude-code/2.1.0; +https://support.anthropic.com/)",
  ],
  [
    "perplexitybot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  ],
  [
    "perplexity-user",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  ],
  [
    "googlebot",
    "Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  ],
  ["google-other", "GoogleOther"],
  [
    "bingbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/116.0.1938.76 Safari/537.36",
  ],
  [
    "meta",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
  ],
  [
    "applebot",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
  ],
  [
    "amazonbot",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot) Chrome/119.0.6045.214 Safari/537.36",
  ],
  [
    "bytespider",
    "Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)",
  ],
  ["ccbot", "CCBot/2.0 (https://commoncrawl.org/faq/)"],
  [
    "duckduckbot",
    "DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)",
  ],
  [
    "mistralai-user",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)",
  ],
  ["curl", "curl/8.5.0"],
  ["wget", "Wget/1.21.4"],
  ["python", "python-requests/2.32.3"],
  ["python", "python-httpx/0.27.0"],
  ["python", "Python-urllib/3.12"],
  ["node", "node"],
  ["node", "undici"],
  ["node", "axios/1.7.2"],
  ["node", "node-fetch/1.0 (+https://github.com/bitinn/node-fetch)"],
  ["node", "Bun/1.1.30"],
  ["go", "Go-http-client/2.0"],
  [
    "other-bot",
    "Mozilla/5.0 (compatible; ExampleBot/1.0; +https://example.test/bot)",
  ],
  ["other-bot", "example-crawler/0.3"],
  [
    "browser",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ],
  [
    "browser",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  ],
  ["check", "create-db-check/1.0 curl/8.5.0"],
  ["other", "some-private-tool/9.9 (owner@example.test)"],
] as const;
