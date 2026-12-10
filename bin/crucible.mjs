#!/usr/bin/env node
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  callMcpRpc,
  callTool,
  CONFIG_PATH,
  DEFAULT_ENDPOINT,
  loadConfig,
  resolveConnection,
  saveConfig,
} from '../lib/client.mjs';

const HELP = `
Crucible CLI — Deterministic Quant Backtesting, Market Snapshots & Safe MCP Execution

Usage:
  crucible snapshot [symbol] [--market US|INDIA|BOTH] [--json]
  crucible backtest <symbol> [--strategy EMA_CROSSOVER|SMA_CROSSOVER|RSI_MEAN_REVERSION|MOMENTUM_BREAKOUT]
                             [--period 1y|2y|5y] [--market US|INDIA] [--capital 10000] [--sl 3] [--tp 7] [--json]
  crucible portfolio [--market US|INDIA|BOTH] [--json]       (requires API key)
  crucible rebalance <weights.json | JSON> [--market US|INDIA] [--json]  (stages human-approval preview)
  crucible login <api-key> [--endpoint <url>]
  crucible logout
  crucible status
  crucible mcp                                               (starts stdio MCP bridge for Claude/Cursor)

Zero-Auth Public Commands:
  snapshot, backtest, and mcp work out-of-the-box with no API key required.
  Authenticated portfolio & rebalance commands use CRUCIBLE_API_KEY or ~/.crucible/config.json.
`;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function formatNum(val, suffix = '') {
  if (val === null || val === undefined || Number.isNaN(Number(val))) return '—';
  return `${Number(val).toFixed(2)}${suffix}`;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '-h' || command === '--help' || command === 'help') {
    console.log(HELP.trim());
    return;
  }

  const { positionals, flags } = parseArgs(rest);

  if (command === 'mcp') {
    const mcpBin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'crucible-mcp.mjs');
    const child = spawn(process.execPath, [mcpBin], { stdio: 'inherit' });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  if (command === 'login') {
    const key = positionals[0];
    if (!key) {
      console.error('Usage: crucible login <api-key> [--endpoint <url>]');
      process.exit(1);
    }
    const existing = loadConfig();
    saveConfig({
      ...existing,
      apiKey: key.trim(),
      endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : existing.endpoint || DEFAULT_ENDPOINT,
    });
    console.log(`Saved Crucible API key to ${CONFIG_PATH}`);
    return;
  }

  if (command === 'logout') {
    const existing = loadConfig();
    delete existing.apiKey;
    saveConfig(existing);
    console.log('Removed saved Crucible API key.');
    return;
  }

  if (command === 'status') {
    const conn = resolveConnection();
    const init = await callMcpRpc('initialize', { protocolVersion: '2025-03-26' });
    const tools = await callMcpRpc('tools/list', {});
    console.log(
      JSON.stringify(
        {
          endpoint: conn.endpoint,
          authenticated: Boolean(conn.apiKey),
          server: init?.serverInfo,
          tools: tools?.tools?.map((t) => t.name) ?? [],
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'snapshot') {
    const symbol = positionals[0];
    const market = typeof flags.market === 'string' ? flags.market.toUpperCase() : 'BOTH';
    const data = await callTool('get_market_snapshot', {
      market,
      ...(symbol ? { symbol } : {}),
    });
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (data.quote) {
      console.log(`${data.symbol} (${data.market}) — Price: ${data.quote.price} | Source: ${data.quote.source || 'Crucible'}`);
    } else {
      console.log(JSON.stringify(data, null, 2));
    }
    return;
  }

  if (command === 'backtest') {
    const symbol = positionals[0];
    if (!symbol) {
      console.error('Usage: crucible backtest <symbol> [--strategy EMA_CROSSOVER] [--period 1y] [--market US|INDIA]');
      process.exit(1);
    }
    const strategyType =
      typeof flags.strategy === 'string' ? flags.strategy.toUpperCase() : 'EMA_CROSSOVER';
    const period = typeof flags.period === 'string' ? flags.period : '1y';
    const params = {};
    if (flags.capital) params.capital = Number(flags.capital);
    if (flags.sl) params.stop_loss_pct = Number(flags.sl);
    if (flags.tp) params.take_profit_pct = Number(flags.tp);

    const data = await callTool('run_backtest', {
      symbol,
      strategyType,
      period,
      ...(typeof flags.market === 'string' ? { market: flags.market.toUpperCase() } : {}),
      params,
    });

    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    if (!data.success) {
      console.error(`Backtest failed: ${data.error || 'Unknown error'}`);
      process.exit(1);
    }

    const m = data.metrics || {};
    console.log(`\n=== ${data.strategyName} (${data.symbol} • ${data.market} • ${data.period}) ===`);
    console.log(`Engine:       ${data.engine} (${data.dataSource})`);
    console.log(`CAGR:         ${formatNum(m.cagrPct ?? m.cagr, '%')}`);
    console.log(`Total Return: ${formatNum(m.totalReturnPct ?? m.total_return_pct, '%')}`);
    console.log(`Sharpe Ratio: ${formatNum(m.sharpeRatio ?? m.sharpe_ratio)}`);
    console.log(`Max Drawdown: ${formatNum(m.maxDrawdownPct ?? m.max_drawdown_pct, '%')}`);
    console.log(`Win Rate:     ${formatNum(m.winRatePct ?? m.win_rate, '%')}`);
    console.log(`Trades:       ${data.totalTradesReturned ?? m.totalTrades ?? '—'}\n`);
    return;
  }

  if (command === 'portfolio') {
    const market = typeof flags.market === 'string' ? flags.market.toUpperCase() : 'BOTH';
    const data = await callTool('get_portfolio_summary', { market });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (command === 'rebalance') {
    const rawTarget = positionals[0];
    if (!rawTarget) {
      console.error('Usage: crucible rebalance <weights.json | \'{"SPY":60,"QQQ":40}\'> [--market US|INDIA]');
      process.exit(1);
    }
    const jsonText = fs.existsSync(rawTarget) ? fs.readFileSync(rawTarget, 'utf8') : rawTarget;
    const targetWeights = JSON.parse(jsonText);
    const data = await callTool('preview_rebalance', {
      targetWeights,
      ...(typeof flags.market === 'string' ? { market: flags.market.toUpperCase() } : {}),
    });
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(`\n=== Staged Rebalance Preview (${data.market} • ${data.currency}) ===`);
    console.log(`Capital:        ${data.totalCapital} (${data.capitalSource})`);
    console.log(`Est. Turnover:  ${data.totalTurnover}`);
    console.log(`Est. Fees:      ${data.estimatedFees}`);
    console.log(`Approval URL:   ${data.approvalUrl}`);
    console.log(`Safety Notice:  ${data.safetyNotice}\n`);
    return;
  }

  console.error(`Unknown command: "${command}". Run "crucible --help" for usage.`);
  process.exit(1);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
