const axios = require('axios');
const BaseDebrid = require('./baseDebrid');

class AllDebrid extends BaseDebrid {
  constructor(apiKey) {
    super(apiKey);
    this.baseURL = 'https://api.alldebrid.com';
  }

  get _agent() {
    return process.env.ALLDEBRID_AGENT || 'flake-wire';
  }

  // POST helper: AllDebrid POST endpoints require form-encoded body with apikey+agent as query string
  async _post(path, fields = {}, { timeout = 15000 } = {}) {
    const url = `${this.baseURL}${path}?apikey=${encodeURIComponent(this.apiKey)}&agent=${encodeURIComponent(this._agent)}`;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) {
      if (Array.isArray(value)) {
        for (const v of value) params.append(key, v);
      } else if (value !== undefined && value !== null) {
        params.append(key, String(value));
      }
    }
    const { data } = await axios.post(url, params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout
    });
    return data;
  }

  async _get(path, query = {}, { timeout = 15000 } = {}) {
    const { data } = await axios.get(`${this.baseURL}${path}`, {
      params: { apikey: this.apiKey, agent: this._agent, ...query },
      timeout
    });
    return data;
  }

  async checkStatus() {
    try {
      const data = await this._get('/v4/user', {}, { timeout: 10000 });
      if (data.status !== 'success') {
        return { status: 'inactive', error: data?.error?.message || 'Unknown error' };
      }
      return { status: 'active', user: data.data?.user };
    } catch (error) {
      return { status: 'inactive', error: error.message };
    }
  }

  async addMagnet(magnetLink) {
    try {
      const data = await this._post('/v4/magnet/upload', { 'magnets[]': magnetLink });
      if (data.status !== 'success' || !data.data?.magnets?.length) {
        throw new Error(data?.error?.message || 'Upload failed');
      }
      return data.data.magnets[0];
    } catch (error) {
      throw new Error(`AllDebrid addMagnet failed: ${error.message}`);
    }
  }

  // Flatten the v4/magnet/files tree structure ([{n,s,l}] or [{n,e:[...]}] ) into a flat list of {filename,size,link}
  _flattenFiles(nodes, prefix = '') {
    const out = [];
    if (!Array.isArray(nodes)) return out;
    for (const node of nodes) {
      const name = node?.n || '';
      if (Array.isArray(node?.e)) {
        out.push(...this._flattenFiles(node.e, prefix ? `${prefix}/${name}` : name));
      } else if (node?.l) {
        out.push({
          filename: prefix ? `${prefix}/${name}` : name,
          name: name,
          size: node.s || 0,
          link: node.l
        });
      }
    }
    return out;
  }

  async _getMagnetFiles(id) {
    try {
      const data = await this._post('/v4/magnet/files', { 'id[]': id });
      if (data.status !== 'success') return [];
      // Response: magnets is an array; each item has { id, files: [tree] }
      const magnets = data.data?.magnets || [];
      const magnet = Array.isArray(magnets) ? magnets.find(m => String(m.id) === String(id)) || magnets[0] : null;
      return this._flattenFiles(magnet?.files || []);
    } catch (e) {
      console.warn('AllDebrid getMagnetFiles error:', e.message);
      return [];
    }
  }

  async getTorrentInfo(id) {
    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const data = await this._post('/v4.1/magnet/status', { id });
        if (data.status !== 'success') {
          throw new Error(data?.error?.message || 'Status failed');
        }
        // v4.1 returns { magnets: {...} } (single) when id is provided
        const magnetsField = data.data?.magnets;
        const magnet = Array.isArray(magnetsField) ? magnetsField[0] : magnetsField;
        if (!magnet) {
          return { magnets: [] };
        }

        // Fetch files separately (v4.1 status no longer includes links)
        const files = await this._getMagnetFiles(id);

        // Merge into legacy shape expected by the rest of the code:
        // - magnet.links: array of { link, filename, size }
        // - magnet.files: array of { name/filename, size }
        magnet.links = files.map(f => ({ link: f.link, filename: f.filename, size: f.size }));
        if (!magnet.files) {
          magnet.files = files.map(f => ({ name: f.filename, filename: f.filename, size: f.size }));
        }

        return { magnets: [magnet] };
      } catch (error) {
        lastErr = error;
        const code = error?.response?.status || 0;
        if (code >= 500 || code === 0) {
          await new Promise(r => setTimeout(r, 750 * attempt));
          continue;
        }
        break;
      }
    }
    throw new Error(`AllDebrid getTorrentInfo failed: ${lastErr?.message || 'Unknown error'}`);
  }

  async getStreamingLinks(id) {
    return this.getTorrentInfo(id);
  }

  async unrestrictLink(link) {
    try {
      const data = await this._post('/v4/link/unlock', { link });
      if (data.status !== 'success') {
        throw new Error(data?.error?.message || 'Unlock failed');
      }
      return { download: data.data?.link, filename: data.data?.filename };
    } catch (error) {
      throw new Error(`AllDebrid unrestrict failed: ${error.message}`);
    }
  }

  async listRecentMagnets() {
    try {
      // POST with no id returns all recent magnets
      const data = await this._post('/v4.1/magnet/status', {});
      if (data.status !== 'success') {
        throw new Error(data?.error?.message || 'Status list failed');
      }
      const magnetsField = data.data?.magnets;
      const list = Array.isArray(magnetsField) ? magnetsField : (magnetsField ? [magnetsField] : []);
      // Populate links for recent magnets that appear ready
      for (const m of list) {
        if (m && (m.statusCode === 4 || m.ready)) {
          try {
            const files = await this._getMagnetFiles(m.id);
            m.links = files.map(f => ({ link: f.link, filename: f.filename, size: f.size }));
          } catch (_) {}
        }
      }
      return list;
    } catch (e) {
      console.warn('AllDebrid listRecentMagnets error:', e.message);
      return [];
    }
  }

  async selectFiles(id, files = 'all') {
    // The new API doesn't require a separate selectFiles call — all files are included by default.
    return true;
  }

  async checkInstant(magnets = []) {
    // AllDebrid removed public instant-availability endpoint.
    // Return empty so callers treat everything as non-instant rather than erroring.
    return [];
  }
}

module.exports = AllDebrid;
