// Preloaded only in a disposable drill service. No production code or
// environment flag can enable a local upstream in the application.
import { mock } from 'node:test';
import { mockSourceHosts } from '../fixtures/source-hosts.js';

const port = Number(process.env.DRILL_PORT);
if (process.env.HOST !== '127.0.0.1' || process.env.PORT !== '0' ||
    !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('演练地址无效');
mockSourceHosts({ mock }, { 'pilot.example.test': 'http://127.0.0.1:' + port });
