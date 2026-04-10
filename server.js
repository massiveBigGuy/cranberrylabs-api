const express = require('express');
const axios = require('axios');
const https = require('https');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3100;

// --- Proxmox API token client ---
// No ticket login needed — token is sent as a header on every request
const proxmox = axios.create({
  baseURL: `https://${process.env.PVE_HOST}:8006/api2/json`,
  headers: {
    Authorization: `PVEAPIToken ${process.env.PROXMOX_TOKEN_ID}=${process.env.PROXMOX_TOKEN_SECRET}`
  },
  httpsAgent: new https.Agent({ rejectUnauthorized: false }),
  timeout: 10000
});

async function pveGet(path) {
  const res = await proxmox.get(path);
  return res.data.data;
}

// --- Simple in-memory cache ---
const cache = new Map();

async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < ttlMs) {
    return { ...hit.data, cached: true };
  }
  const data = await fn();
  cache.set(key, { data, ts: Date.now() });
  return { ...data, cached: false };
}

// --- CORS ---
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || 'https://cranberrylabs.net';

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOWED_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// --- Health check ---
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// --- Cluster status ---
app.get('/api/cluster/status', async (req, res) => {
  try {
    const result = await cached('cluster', 30000, async () => {
      const nodes = await pveGet('/nodes');

      const nodeDetails = await Promise.all(
        nodes.map(async (node) => {
          try {
            const status = await pveGet(`/nodes/${node.node}/status`);
            return {
              name: node.node,
              online: node.status === 'online',
              cpu: {
                usage_percent: Math.round((status.cpu || 0) * 100 * 10) / 10,
                cores: status.cpuinfo?.cpus || null
              },
              ram: {
                used_gb: Math.round((status.memory?.used || 0) / 1073741824 * 10) / 10,
                total_gb: Math.round((status.memory?.total || 0) / 1073741824 * 10) / 10,
                usage_percent: status.memory?.total
                  ? Math.round((status.memory.used / status.memory.total) * 100 * 10) / 10
                  : null
              },
              uptime_hours: status.uptime
                ? Math.round(status.uptime / 3600 * 10) / 10
                : null
            };
          } catch (err) {
            return { name: node.node, online: false, error: err.message };
          }
        })
      );

      return { nodes: nodeDetails, queried_at: new Date().toISOString() };
    });

    res.json(result);
  } catch (err) {
    console.error('[cluster/status] error:', err.message);
    res.status(502).json({ error: 'Failed to reach Proxmox API', detail: err.message });
  }
});

// --- Topology ---
app.get('/api/topology', async (req, res) => {
  try {
    const result = await cached('topology', 30000, async () => {
      const nodes = await pveGet('/nodes');

      const topology = await Promise.all(
        nodes.map(async (node) => {
          try {
            const [status, vms] = await Promise.all([
              pveGet(`/nodes/${node.node}/status`),
              pveGet(`/nodes/${node.node}/qemu`)
            ]);

            return {
              name: node.node,
              online: node.status === 'online',
              cpu_percent: Math.round((status.cpu || 0) * 100 * 10) / 10,
              ram_percent: status.memory?.total
                ? Math.round((status.memory.used / status.memory.total) * 100 * 10) / 10
                : null,
              vms: vms.map(vm => ({
                vmid: vm.vmid,
                name: vm.name || `VM ${vm.vmid}`,
                status: vm.status,
                online: vm.status === 'running'
              }))
            };
          } catch (err) {
            return { name: node.node, online: false, error: err.message, vms: [] };
          }
        })
      );

      return { nodes: topology, queried_at: new Date().toISOString() };
    });

    res.json(result);
  } catch (err) {
    console.error('[topology] error:', err.message);
    res.status(502).json({ error: 'Failed to reach Proxmox API', detail: err.message });
  }
});

// --- Catch-all ---
app.use((req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[cranberrylabs-api] listening on port ${PORT}`);
});
