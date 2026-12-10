// Creates (and later removes) the Apple signing certificate and App Store provisioning profile
// for a single CI build, using the App Store Connect API key — so no computer is ever needed.
//
//   node ci/apple-signing.mjs setup     -> writes ci-secrets/ + credentials.json, prints IDs to $GITHUB_ENV
//   node ci/apple-signing.mjs cleanup   -> deletes the profile and revokes the certificate made by setup
//
// Revoking a distribution certificate does not affect builds already sent to TestFlight or the App Store.
//
// Env: ASC_KEY_PATH, ASC_KEY_ID, ASC_ISSUER_ID, BUNDLE_ID, (cleanup) SIGNING_CERT_ID, SIGNING_PROFILE_ID

import { createPrivateKey, createSign, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const API = 'https://api.appstoreconnect.apple.com/v1';
const env = (name) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
};

const b64url = (buf) => Buffer.from(buf).toString('base64url');

function token() {
  const key = createPrivateKey(readFileSync(env('ASC_KEY_PATH'), 'utf8'));
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: env('ASC_KEY_ID'), typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({ iss: env('ASC_ISSUER_ID'), iat: now, exp: now + 15 * 60, aud: 'appstoreconnect-v1' }),
  );
  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  const sig = signer.sign({ key, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${b64url(sig)}`;
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`${method} ${path} -> ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

const sh = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'] });

function toGithubEnv(name, value) {
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `${name}=${value}\n`);
}

async function setup() {
  const dir = 'ci-secrets';
  mkdirSync(dir, { recursive: true });
  const run = process.env.GITHUB_RUN_ID ?? String(Date.now());

  // 1. Private key + certificate signing request.
  sh('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/key.pem`,
    '-subj', '/CN=CozyRow CI/O=CozyRow/C=US', '-out', `${dir}/csr.pem`]);
  const csr = readFileSync(`${dir}/csr.pem`, 'utf8');

  // 2. Apple Distribution certificate.
  let cert;
  try {
    cert = await api('POST', '/certificates', {
      data: { type: 'certificates', attributes: { certificateType: 'DISTRIBUTION', csrContent: csr } },
    });
  } catch (e) {
    if (String(e.message).includes('maximum') || String(e.message).includes('already have a current')) {
      throw new Error(
        'Apple says you already have the maximum number of distribution certificates. ' +
          'Revoke an unused one at developer.apple.com > Certificates, then run the build again.\n' + e.message,
      );
    }
    throw e;
  }
  const certId = cert.data.id;
  toGithubEnv('SIGNING_CERT_ID', certId);
  console.log(`Created distribution certificate ${certId}`);
  writeFileSync(`${dir}/cert.cer`, Buffer.from(cert.data.attributes.certificateContent, 'base64'));

  // 3. App Store provisioning profile for the bundle ID.
  const bundleId = env('BUNDLE_ID');
  const bundles = await api('GET', `/bundleIds?filter[identifier]=${encodeURIComponent(bundleId)}&limit=200`);
  const bundle = bundles.data.find((b) => b.attributes.identifier === bundleId);
  if (!bundle) throw new Error(`Bundle ID ${bundleId} is not registered at developer.apple.com`);

  const profile = await api('POST', '/profiles', {
    data: {
      type: 'profiles',
      attributes: { name: `CozyRow App Store CI ${run}`, profileType: 'IOS_APP_STORE' },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: bundle.id } },
        certificates: { data: [{ type: 'certificates', id: certId }] },
      },
    },
  });
  toGithubEnv('SIGNING_PROFILE_ID', profile.data.id);
  console.log(`Created provisioning profile ${profile.data.id}`);
  writeFileSync(`${dir}/profile.mobileprovision`, Buffer.from(profile.data.attributes.profileContent, 'base64'));

  // 4. Bundle key + certificate into a .p12 (SHA1-3DES so Expo's tooling can read it).
  sh('openssl', ['x509', '-inform', 'DER', '-in', `${dir}/cert.cer`, '-out', `${dir}/cert.pem`]);
  const password = randomBytes(18).toString('base64url');
  sh('openssl', ['pkcs12', '-export', '-inkey', `${dir}/key.pem`, '-in', `${dir}/cert.pem`,
    '-out', `${dir}/dist.p12`, '-passout', `pass:${password}`,
    '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1']);

  // 5. Tell EAS to use these local credentials.
  writeFileSync(
    'credentials.json',
    JSON.stringify(
      {
        ios: {
          provisioningProfilePath: `${dir}/profile.mobileprovision`,
          distributionCertificate: { path: `${dir}/dist.p12`, password },
        },
      },
      null,
      2,
    ),
  );
  console.log('Wrote credentials.json');
}

async function cleanup() {
  for (const [kind, id] of [
    ['profiles', process.env.SIGNING_PROFILE_ID],
    ['certificates', process.env.SIGNING_CERT_ID],
  ]) {
    if (!id) continue;
    try {
      await api('DELETE', `/${kind}/${id}`);
      console.log(`Removed ${kind} ${id}`);
    } catch (e) {
      if (e.status === 404) console.log(`${kind} ${id} already gone`);
      else console.log(`Could not remove ${kind} ${id}: ${e.message}`);
    }
  }
}

const cmd = process.argv[2];
(cmd === 'setup' ? setup() : cmd === 'cleanup' ? cleanup() : Promise.reject(new Error('Use setup or cleanup')))
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
