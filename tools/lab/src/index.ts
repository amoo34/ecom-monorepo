import { c } from './util.js';
import { healthCommand } from './commands/health.js';
import { isolationCommand } from './commands/isolation.js';
import { stateCommand } from './commands/state.js';
import { orderCreateCommand } from './commands/order.js';
import { scenarioCommand } from './commands/scenario.js';

const [command, ...args] = process.argv.slice(2);

function usage(): void {
  console.log(`
${c.bold}saga-ecommerce lab${c.reset}  ${c.dim}— the operator's view of the whole system${c.reset}

  ${c.cyan}npm run lab -- health${c.reset}
      Are the six databases and six services alive, and is each service
      connected to its own database?

  ${c.cyan}npm run lab -- isolation${c.reset}
      Prove that database-per-service is physically enforced, then show why
      that makes a cross-service transaction impossible.

  ${c.cyan}npm run lab -- order create [SKU:QTY ...]${c.reset}
      Create an order through the gateway.
      ${c.dim}e.g. npm run lab -- order create SKU-KEYBOARD:1 SKU-CABLE:2${c.reset}

  ${c.cyan}npm run lab -- scenario <key|list|all>${c.reset}
      Run a named failure scenario end to end and print what every service did.
      ${c.dim}e.g. npm run lab -- scenario shipping-fails${c.reset}

  ${c.cyan}npm run lab -- state [orderId]${c.reset}
      Dump one order's footprint across all six databases at once.
      Without an id, lists the most recent orders.

  ${c.dim}More commands arrive with later phases (scenario running, failure
  injection, saga inspection, message replay).${c.reset}
`);
}

try {
  switch (command) {
    case 'health':
      await healthCommand();
      break;
    case 'isolation':
      await isolationCommand();
      break;
    case 'state':
      await stateCommand(args[0]);
      break;
    case 'scenario':
      await scenarioCommand(args[0]);
      break;
    case 'order':
      if (args[0] === 'create') await orderCreateCommand(args.slice(1));
      else usage();
      break;
    default:
      usage();
  }
  process.exit(0);
} catch (err) {
  console.error(`\n${c.red}lab failed:${c.reset} ${(err as Error).message}\n`);
  process.exit(1);
}
