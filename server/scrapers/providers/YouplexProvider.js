const BaseProvider = require('./BaseProvider');
const cheerio = require('cheerio');

class YouplexProvider extends BaseProvider {
    constructor() {
        super('YouPlex', {
            baseURL: 'https://torrents.youplex.site',
            priority: 12,
            supportsMovies: true,
            supportsTV: true,
            minRequestInterval: 2000, // 2 seconds between requests
            minSeeders: 0
        });

        // Alternative mirrors if main site is down
        this.mirrors = [
            'https://torrents.youplex.site',
            'https://youplex.site',
            'https://www.youplex.site'
        ];
        this.currentMirrorIndex = 0;
    }

    async search(data) {
        try {
            const { title, year, type, season, episode } = data;

            console.log(`DEBUG: YouPlex searching for: ${title} (type: ${type})`);

            // Build search query - clean format (NO YEARS for YouPlex)
            let searchQuery = this.cleanSearchQuery(title);

            // Add season/episode info for TV shows
            if (type === 'tv' && season !== null && episode !== null) {
                searchQuery += ` S${season.toString().padStart(2, '0')}E${episode.toString().padStart(2, '0')}`;
            } else if (type === 'tv' && season !== null) {
                searchQuery += ` S${season.toString().padStart(2, '0')}`;
            }

            // Note: YouPlex does NOT include years in search URLs
            // Example: https://torrents.youplex.site/search/the%20matrix/

            const searchURL = `${this.baseURL}/search/${encodeURIComponent(searchQuery)}/`;
            console.log(`DEBUG: YouPlex URL: ${searchURL}`);

            const response = await this.client.get(searchURL, {
                timeout: 15000,
                headers: {
                    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                    'Accept-Language': 'en-US,en;q=0.5',
                    'Referer': this.baseURL,
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                }
            });

            console.log(`DEBUG: YouPlex response status: ${response.status}`);
            const results = this.parseSearchResults(response.data, data);
            console.log(`DEBUG: YouPlex found ${results.length} results`);
            return results;

        } catch (error) {
            console.error('YouPlex search error:', error.message);

            // Try alternative mirrors
            if (this.currentMirrorIndex < this.mirrors.length - 1) {
                this.currentMirrorIndex++;
                this.baseURL = this.mirrors[this.currentMirrorIndex];
                console.log(`Trying YouPlex mirror: ${this.baseURL}`);
                return this.search(data); // Retry with next mirror
            }

            return [];
        }
    }

    parseSearchResults(html, searchData) {
        const $ = cheerio.load(html);
        const results = [];

        // YouPlex embeds data in a Next.js __NEXT_DATA__ script tag
        const nextDataText = $('#__NEXT_DATA__').text();
        if (nextDataText) {
            try {
                const nextData = JSON.parse(nextDataText);
                const items = nextData?.props?.pageProps?.data;
                if (Array.isArray(items)) {
                    for (const item of items) {
                        const parsed = this.parseNextDataItem(item, searchData);
                        if (parsed) results.push(...parsed);
                    }
                }
            } catch (e) {
                console.error('YouPlex __NEXT_DATA__ parse error:', e.message);
            }
        }

        return results;
    }

    parseNextDataItem(item, searchData) {
        const results = [];
        const title = item.title || '';
        const year = item.year ? parseInt(item.year) : null;
        const imdbId = item.imdb_id || null;

        if (!title) return results;

        // Check title match
        if (!this.isResultMatch(title, searchData)) return results;

        const torrentsObj = item.torrents || {};

        // Iterate over languages (prefer 'en', then others)
        const langs = Object.keys(torrentsObj);
        const preferredLangs = langs.includes('en') ? ['en', ...langs.filter(l => l !== 'en')] : langs;

        for (const lang of preferredLangs) {
            const qualities = torrentsObj[lang] || {};
            for (const [quality, torrentData] of Object.entries(qualities)) {
                // Decode HTML entities in magnet URL
                const rawUrl = (torrentData.url || torrentData.magnet || '').replace(/&amp;/g, '&');
                if (!rawUrl.startsWith('magnet:')) continue;

                const hashMatch = rawUrl.match(/btih:([a-fA-F0-9]{40})/i);
                const hash = hashMatch ? hashMatch[1].toLowerCase() : '';

                const releaseName = `${title} (${year}) ${quality}`;

                results.push(this.createResult({
                    name: releaseName,
                    title: title,
                    year: year,
                    quality: this.filters.detectQuality(quality) || quality,
                    size: 0,
                    sizeStr: '',
                    seeders: torrentData.seeds || torrentData.peers || 0,
                    leechers: torrentData.peers || 0,
                    hash: hash,
                    url: rawUrl,
                    magnet: rawUrl,
                    type: searchData.type || 'movie',
                    language: lang,
                    verified: true,
                    imdb: imdbId,
                    uploadedAt: null,
                    uploader: 'YouPlex',
                    category: this.determineCategory(title, searchData.type),
                    info: `YouPlex • ${quality}`
                }));
            }
        }

        return results;
    }

    isResultMatch(title, searchData) {
        // Check title match
        if (!this.filters.checkTitleMatch(
            searchData.title,
            title,
            searchData.year,
            searchData.aliases || []
        )) {
            return false;
        }

        // Check for undesirable content
        if (this.filters.hasUndesirableContent(title)) {
            return false;
        }

        return true;
    }

    determineContentType(title, searchType) {
        // Prioritize search type
        if (searchType === 'tv') {
            return 'tv';
        }
        if (searchType === 'movie') {
            return 'movie';
        }

        // Determine from title patterns
        const tvPatterns = /S\d{1,2}E\d{1,2}|Season|Episode|\d+x\d+/i;
        if (tvPatterns.test(title)) {
            return 'tv';
        }

        return 'movie';
    }

    determineCategory(title, searchType) {
        if (searchType === 'tv') {
            return 'TV Shows';
        }
        if (searchType === 'movie') {
            return 'Movies';
        }

        // Determine from title
        const tvPatterns = /S\d{1,2}E\d{1,2}|Season|Episode|\d+x\d+/i;
        if (tvPatterns.test(title)) {
            return 'TV Shows';
        }

        return 'Movies';
    }

    extractTitleFromName(fullName) {
        // Remove common patterns like quality, year, etc.
        return fullName
            .replace(/\d{4}/g, '')
            .replace(/\b(1080p|720p|480p|4K|HD|BluRay|BRRip|DVDRip|WEBRip|WEB-DL|HDTV|Cam|TS|SCR)\b/gi, '')
            .replace(/\b(S\d{1,2}E\d{1,2})\b/gi, '')
            .replace(/\[.*?\]/g, '') // Remove brackets content
            .replace(/\(.*?\)/g, '') // Remove parentheses content
            .replace(/[._-]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    extractYearFromName(name) {
        const yearMatch = name.match(/\b(19|20)\d{2}\b/);
        return yearMatch ? parseInt(yearMatch[0]) : null;
    }

    cleanSearchQuery(title) {
        return title
            .replace(/[,:]/g, '') // Remove colons and commas
            .replace(/\s+/g, ' ') // Normalize spaces
            .replace(/\s*:\s*/g, ' ') // Clean up colon spacing
            .trim();
    }

    // Override availability check to try multiple mirrors
    async isAvailable() {
        for (let i = 0; i < this.mirrors.length; i++) {
            try {
                const mirror = this.mirrors[i];
                const response = await this.client.get(mirror, {
                    timeout: 10000,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                    }
                });

                if (response.status === 200) {
                    this.baseURL = mirror;
                    this.currentMirrorIndex = i;
                    console.log(`YouPlex available at: ${mirror}`);
                    return true;
                }
            } catch (error) {
                console.log(`YouPlex mirror ${this.mirrors[i]} not available:`, error.message);
                continue;
            }
        }

        console.error('All YouPlex mirrors are unavailable');
        return false;
    }
}

module.exports = YouplexProvider;