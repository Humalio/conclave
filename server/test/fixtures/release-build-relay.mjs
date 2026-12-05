import { runMcp } from '../../../deploy/client/connector/mcpserver.mjs';

await runMcp(process.cwd(), { home: process.argv[2] });
