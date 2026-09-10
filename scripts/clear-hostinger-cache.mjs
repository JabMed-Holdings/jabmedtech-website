#!/usr/bin/env node
import axios from 'axios';
import process from 'process';

const API_BASE = process.env.HOSTINGER_API_BASE || 'https://developers.hostinger.com';
const TOKEN = process.env.HOSTINGER_API_TOKEN;
const domain = process.env.HOSTINGER_DEPLOY_DOMAIN;

if (!TOKEN || !domain) {
  console.warn('Warning: HOSTINGER_API_TOKEN or HOSTINGER_DEPLOY_DOMAIN is missing. Skipping cache clear.');
  process.exit(0);
}

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
};

async function resolveUsername(targetDomain) {
  const url = `${API_BASE}/api/hosting/v1/websites?domain=${encodeURIComponent(targetDomain)}`;
  const response = await axios.get(url, { headers, validateStatus: () => true });

  if (response.status !== 200) {
    throw new Error(`Failed to resolve website (${response.status}): ${JSON.stringify(response.data)}`);
  }

  const websites = response.data?.data;
  if (!websites?.length || !websites[0].username) {
    throw new Error(`No website found for domain: ${targetDomain}`);
  }

  return websites[0].username;
}

function warnAndContinue(message) {
  console.warn(`Warning: ${message}`);
  console.warn('Continuing deployment workflow without Hostinger cache purge.');
  process.exit(0);
}

async function main() {
  const username = await resolveUsername(domain);
  const url = `${API_BASE}/api/hosting/v1/accounts/${username}/websites/${domain}/cache/clear`;
  const response = await axios.delete(url, { headers, validateStatus: () => true });
  const responseBody = JSON.stringify(response.data ?? {});

  if (response.status === 200) {
    console.log(`Cleared Hostinger cache for ${domain}.`);
    return;
  }

  if (
    response.status === 404 ||
    responseBody.includes('could not be found') ||
    responseBody.includes('route api/public/v1')
  ) {
    warnAndContinue(
      `Hostinger cache clear is unavailable for ${domain} (${response.status}): ${responseBody}`,
    );
  }

  warnAndContinue(`Hostinger cache clear failed for ${domain} (${response.status}): ${responseBody}`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  warnAndContinue(`Hostinger cache clear error for ${domain}: ${message}`);
});