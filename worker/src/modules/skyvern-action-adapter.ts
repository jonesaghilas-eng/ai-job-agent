import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { BrowserActionBroker, type BrowserActionDecision } from './browser-action-broker.js';

type SkyvernActionProposal = {
  nonce?: string;
  actionType?: string;
  currentUrl?: string;
  targetUrl?: string;
  description?: string;
  fieldType?: string;
  isFormSubmit?: boolean;
  // Host-execution metadata. These are opaque proposals: the host resolves the
  // value and authorizes every mutation through BrowserActionBroker.
  selector?: string;
  valueRef?: string;
  policyBlocked?: boolean;
};

export type { SkyvernActionProposal };

export type SkyvernActionAdapter = {
  url: string;
  authToken: string;
  nonce: string;
  proposals: ReadonlyArray<Omit<SkyvernActionProposal, 'nonce'>>;
  stop: () => Promise<void>;
};

function secretMatches(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function mapActionType(value: string): string {
  return value.toUpperCase().replace(/^ACTIONTYPE\./, '').replace(/[^A-Z_]/g, '');
}

async function authorizeProposal(broker: BrowserActionBroker, proposal: SkyvernActionProposal): Promise<BrowserActionDecision> {
  const type = mapActionType(proposal.actionType ?? '');
  if (type === 'GOTO_URL' || type === 'NAVIGATE') {
    return broker.authorize({ kind: 'NAVIGATE', url: proposal.targetUrl });
  }
  if (type === 'SCROLL') {
    return broker.authorize({ kind: 'SCROLL', currentUrl: proposal.currentUrl });
  }
  if (type === 'WAIT' || type === 'EXTRACT' || type === 'COMPLETE' || type === 'TERMINATE') return 'ALLOW';
  if (type === 'CLICK') {
    // A JavaScript button labelled "Continue" can still dispatch the final
    // application request. Upstream metadata cannot prove otherwise, so the
    // prepare-only Skyvern engine never executes clicks in production. It may
    // navigate by an explicitly brokered URL and return click proposals for the
    // deterministic host to inspect.
    return 'DENY';
  }
  if (type === 'INPUT_TEXT') {
    // Skyvern never receives candidate values or credentials. A separately
    // authorized host filler resolves FactRef/CredentialRef locally.
    return /^(?:FactRef|CredentialRef)(?:\([A-Za-z0-9_.:-]{1,240}\)|:[A-Za-z0-9_.:-]{1,240})$/.test(proposal.valueRef ?? '')
      ? 'HOST_HANDLED'
      : 'DENY';
  }
  if (type === 'UPLOAD_FILE') return 'HOST_HANDLED';
  if (type === 'SELECT_OPTION') {
    return /^FactRef(?:\([A-Za-z0-9_.:-]{1,240}\)|:[A-Za-z0-9_.:-]{1,240})$/.test(proposal.valueRef ?? '')
      ? 'HOST_HANDLED'
      : 'DENY';
  }
  // Checkbox semantics are ambiguous: it may be legal consent or marketing.
  if (type === 'CHECKBOX') return 'DENY';
  // Enter/keypress, downloads, JS and unknown upstream action types are denied.
  return 'DENY';
}

export async function startSkyvernActionAdapter(args: {
  broker: BrowserActionBroker;
  jobKey: string;
}): Promise<SkyvernActionAdapter> {
  const authToken = randomBytes(32).toString('base64url');
  const nonce = randomBytes(24).toString('base64url');
  const proposals: Array<Omit<SkyvernActionProposal, 'nonce'>> = [];
  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress ?? '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/authorize' || !secretMatches(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''), authToken)) {
      res.writeHead(401).end();
      return;
    }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) req.destroy();
      else chunks.push(chunk);
    });
    req.on('end', () => {
      void (async () => {
        try {
          const proposal = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SkyvernActionProposal;
          if (proposal.nonce !== nonce) throw new Error('nonce_mismatch');
          const policyBlocked = /terms|privacy|gdpr|consent|villkor|integritet|samtycke|newsletter|marketing|nyhetsbrev|erbjudanden|kampanj/i.test(
            `${proposal.description ?? ''} ${proposal.fieldType ?? ''}`,
          );
          const redacted = {
            actionType: proposal.actionType,
            currentUrl: proposal.currentUrl ? new URL(proposal.currentUrl).origin : undefined,
            targetUrl: proposal.targetUrl ? new URL(proposal.targetUrl).origin : undefined,
            description: proposal.description ? '[REDACTED]' : undefined,
            fieldType: proposal.fieldType?.slice(0, 80),
            isFormSubmit: Boolean(proposal.isFormSubmit),
            selector: proposal.selector?.slice(0, 240),
            valueRef: proposal.valueRef,
            policyBlocked,
          };
          proposals.push(redacted);
          const decision = policyBlocked ? 'DENY' : await authorizeProposal(args.broker, proposal);
          res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ decision, jobKey: args.jobKey }));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ decision: 'DENY' }));
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    authToken,
    nonce,
    proposals,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
