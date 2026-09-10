#!/usr/bin/env node
/**
 * Deploy a static site archive to Hostinger via the official API.
 * Used by GitHub Actions (HOSTINGER_API_TOKEN) and local tooling.
 */
import { createReadStream, existsSync, statSync } from 'fs';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import path from 'path';
import process from 'process';
import axios from 'axios';
import tus from 'tus-js-client';

dns.setDefaultResultOrder('ipv4first');

const API_BASE = process.env.HOSTINGER_API_BASE || 'https://developers.hostinger.com';
const TOKEN = process.env.HOSTINGER_API_TOKEN;
const REQUEST_TIMEOUT_MS = 120_000;
const UPLOAD_MAX_ATTEMPTS = 5;
const MAX_ARCHIVE_BYTES = 350 * 1024 * 1024;
const ipv4HttpsAgent = new https.Agent({ family: 4, keepAlive: true });
const ipv4HttpAgent = new http.Agent({ family: 4, keepAlive: true });
const axiosIPv4 = {
  httpAgent: ipv4HttpAgent,
  httpsAgent: ipv4HttpsAgent,
  family: 4,
};

if (!TOKEN) {
  console.error('HOSTINGER_API_TOKEN is required.');
  process.exit(1);
}

const archivePath = process.argv[2];
const domain = process.env.HOSTINGER_DEPLOY_DOMAIN;

if (!archivePath || !domain) {
  console.error('Usage: HOSTINGER_DEPLOY_DOMAIN=<domain> node deploy-hostinger-api.mjs <archive.zip>');
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${TOKEN}`,
  'Content-Type': 'application/json',
};

function formatResponseBody(data) {
  if (data === undefined || data === null) {
    return '';
  }
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function formatHttpFailure(context, endpoint, status, body, fallbackMessage = '') {
  const statusPart = status ? `HTTP ${status}` : 'no HTTP response';
  const bodyPart = body || fallbackMessage || 'empty response body';
  return `${context} at ${endpoint} (${statusPart}): ${bodyPart}`;
}

function logHttpFailure(context, endpoint, status, body, fallbackMessage = '') {
  const message = formatHttpFailure(context, endpoint, status, body, fallbackMessage);
  console.error(message);
  return message;
}

function formatAxiosError(error, context, endpoint = '') {
  if (!axios.isAxiosError(error)) {
    const message = error instanceof Error ? error.message : String(error);
    return endpoint ? `${context} at ${endpoint}: ${message}` : `${context}: ${message}`;
  }

  const status = error.response?.status;
  const body = formatResponseBody(error.response?.data);
  const resolvedEndpoint = endpoint || error.config?.url || 'unknown endpoint';
  return formatHttpFailure(context, resolvedEndpoint, status, body, error.message);
}

function validateArchive(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(`Archive not found: ${filePath}`);
  }

  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size <= 0) {
    throw new Error(`Archive is empty or invalid: ${filePath}`);
  }

  if (stats.size > MAX_ARCHIVE_BYTES) {
    throw new Error(
      `Archive is too large (${stats.size} bytes). Hostinger upload limit for this script is ${MAX_ARCHIVE_BYTES} bytes.`
    );
  }

  return stats;
}

function retryDelayMs(attempt) {
  return Math.min(45_000, 8000 * 2 ** (attempt - 1));
}

async function withRetries(label, fn) {
  let lastError;

  for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`${label} attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS} failed: ${message}`);

      if (attempt < UPLOAD_MAX_ATTEMPTS) {
        const delayMs = retryDelayMs(attempt);
        console.error(`Retrying ${label} in ${delayMs}ms (fresh upload credentials will be requested)...`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  throw lastError;
}

async function verifyApiAccess(targetDomain) {
  const endpoint = `${API_BASE}/api/hosting/v1/websites?domain=${encodeURIComponent(targetDomain)}`;
  const response = await axios.get(endpoint, {
    headers,
    timeout: REQUEST_TIMEOUT_MS,
    validateStatus: () => true,
    ...axiosIPv4,
  });

  if (response.status === 401 || response.status === 403) {
    throw new Error(
      logHttpFailure(
        'Hostinger API token is invalid or unauthorized',
        endpoint,
        response.status,
        formatResponseBody(response.data)
      )
    );
  }

  if (response.status !== 200) {
    throw new Error(
      logHttpFailure(
        'Failed to verify Hostinger API access',
        endpoint,
        response.status,
        formatResponseBody(response.data)
      )
    );
  }

  const websites = response.data?.data;
  if (!websites?.length || !websites[0].username) {
    throw new Error(`No website found for domain: ${targetDomain}`);
  }

  const website = websites[0];
  console.log(
    `Verified API access for ${website.domain} (username: ${website.username}, root: ${website.root_directory})`
  );

  return website;
}

async function fetchUploadCredentials(username, targetDomain) {
  const endpoint = `${API_BASE}/api/hosting/v1/files/upload-urls`;
  const response = await axios.post(
    endpoint,
    { username, domain: targetDomain },
    {
      headers,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
      ...axiosIPv4,
    }
  );

  if (response.status !== 200) {
    throw new Error(
      logHttpFailure(
        'Failed to fetch upload credentials',
        endpoint,
        response.status,
        formatResponseBody(response.data)
      )
    );
  }

  const { url: uploadUrl, auth_key: authToken, rest_auth_key: authRestToken } = response.data;
  if (!uploadUrl || !authToken || !authRestToken) {
    throw new Error('Invalid upload credentials received from API');
  }

  return response.data;
}

async function preUploadArchive(uploadUrlWithFile, uploadHeaders) {
  console.log(`Posting TUS pre-upload request to ${uploadUrlWithFile}`);

  try {
    const response = await axios.post(uploadUrlWithFile, '', {
      headers: uploadHeaders,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
      ...axiosIPv4,
    });

    if (response.status === 201) {
      return;
    }

    throw new Error(
      logHttpFailure(
        'Pre-upload request failed',
        uploadUrlWithFile,
        response.status,
        formatResponseBody(response.data)
      )
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Pre-upload request failed at ')) {
      throw error;
    }

    throw new Error(formatAxiosError(error, 'Pre-upload request failed', uploadUrlWithFile));
  }
}

async function uploadArchive(filePath, uploadCredentials) {
  const { url: uploadUrl, auth_key: authToken, rest_auth_key: authRestToken } = uploadCredentials;
  const archiveBasename = path.basename(filePath);
  const uploadUrlWithFile = `${uploadUrl.replace(/\/$/, '')}/${archiveBasename}?override=true`;
  const stats = validateArchive(filePath);
  const uploadHeaders = {
    'X-Auth': authToken,
    'X-Auth-Rest': authRestToken,
    'upload-length': String(stats.size),
    'upload-offset': '0',
  };

  await preUploadArchive(uploadUrlWithFile, uploadHeaders);

  await new Promise((resolve, reject) => {
    const upload = new tus.Upload(createReadStream(filePath), {
      uploadUrl: uploadUrlWithFile,
      headers: uploadHeaders,
      uploadSize: stats.size,
      uploadDataDuringCreation: false,
      parallelUploads: 1,
      chunkSize: 10 * 1024 * 1024,
      retryDelays: [1000, 2000, 4000, 8000, 16000, 20000],
      removeFingerprintOnSuccess: true,
      metadata: {
        filename: archiveBasename,
      },
      onError: (error) => {
        reject(new Error(`TUS upload failed for ${uploadUrlWithFile}: ${error?.message || String(error)}`));
      },
      onSuccess: () => resolve(),
    });

    upload.start();
  });

  return archiveBasename;
}

async function triggerDeploy(username, targetDomain, archiveBasename) {
  const endpoint = `${API_BASE}/api/hosting/v1/accounts/${username}/websites/${targetDomain}/deploy`;
  const response = await axios.post(
    endpoint,
    { archive_path: archiveBasename },
    {
      headers,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
      ...axiosIPv4,
    }
  );

  if (response.status !== 200) {
    throw new Error(
      logHttpFailure(
        'Deploy trigger failed',
        endpoint,
        response.status,
        formatResponseBody(response.data)
      )
    );
  }

  return response.data;
}

async function main() {
  const archiveStats = validateArchive(archivePath);
  console.log(`Deploying ${archivePath} (${archiveStats.size} bytes) to ${domain}`);

  const website = await verifyApiAccess(domain);
  const username = website.username;
  const deployEndpoint = `${API_BASE}/api/hosting/v1/accounts/${username}/websites/${domain}/deploy`;
  console.log(`Resolved deploy endpoint: ${deployEndpoint}`);

  const archiveBasename = await withRetries('Archive upload', async (attempt) => {
    console.log(`Archive upload attempt ${attempt}/${UPLOAD_MAX_ATTEMPTS}`);
    const uploadCredentials = await fetchUploadCredentials(username, domain);
    return uploadArchive(archivePath, uploadCredentials);
  });
  console.log(`Uploaded archive: ${archiveBasename}`);

  const deployResult = await triggerDeploy(username, domain, archiveBasename);
  console.log('Deployment triggered successfully.');
  console.log(JSON.stringify(deployResult, null, 2));
}

main().catch((error) => {
  console.error('Deployment failed.');
  console.error(error instanceof Error ? error.message : String(error));
  if (error instanceof Error && error.stack) {
    console.error(error.stack);
  }
  process.exit(1);
});