// node collect.mjs FILE : opens the encrypted numbers, adds the newest ones, writes the file back encrypted.
// Which channels to read is inside the encrypted file. The log of a public repository is public: it gets counts only.
import fs from 'node:fs';
import { open, seal } from './crypt.mjs';

const FILE = process.argv[2], { PAGE_PASSWORD, YOUTUBE_KEY, FOLLOWERS } = process.env;
const NOW = new Date(), HOUR = 3600e3, DAY = 24 * HOUR;
const POSTS = `query($o:OrganizationId!, $after:String){ posts(first: 100, after: $after, input:{organizationId:$o,
  filter:{status:[sent]}, sort:[{field:dueAt, direction:desc}]}){
  edges { node { id channelService sentAt externalLink text metricsUpdatedAt metrics { type value } } }
  pageInfo { hasNextPage endCursor } } }`;

async function json(url, init, name) {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  return r.json();
}
async function gql(key, query, variables = {}) {
  const d = await json('https://api.buffer.com', { method: 'POST', body: JSON.stringify({ query, variables }),
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, 'Buffer');
  if (d.errors) throw new Error('Buffer: odbijen upit');
  return d.data;
}
async function sent(key) {
  if (!key) throw new Error('Buffer: nema ključa');
  const o = (await gql(key, '{ account { organizations { id } } }')).account.organizations[0].id, out = [];
  for (let after = null; ;) {
    const { edges, pageInfo } = (await gql(key, POSTS, { o, after })).posts;
    out.push(...edges.map(e => e.node));
    if (!pageInfo.hasNextPage) return out;
    after = pageInfo.endCursor;
  }
}
const yt = (what, query) => {
  if (!YOUTUBE_KEY) throw new Error('YouTube: nema ključa');
  return json(`https://www.googleapis.com/youtube/v3/${what}?${new URLSearchParams(query)}`, { headers: { 'x-goog-api-key': YOUTUBE_KEY } }, 'YouTube');
};
async function uploads(id) {
  const found = await yt('channels', { part: 'statistics', id }), ids = [], videos = [];
  for (let pageToken = ''; ;) {
    const d = await yt('playlistItems', { part: 'contentDetails', playlistId: 'UU' + id.slice(2), maxResults: 50, ...(pageToken && { pageToken }) });
    ids.push(...d.items.map(i => i.contentDetails.videoId));
    if (!(pageToken = d.nextPageToken)) break;
  }
  for (let k = 0; k < ids.length; k += 50)
    videos.push(...(await yt('videos', { part: 'snippet,contentDetails,statistics,status', id: ids.slice(k, k + 50).join() })).items);
  return { subscribers: +found.items[0].statistics.subscriberCount || 0, videos: videos.filter(v => v.status.privacyStatus === 'public') };
}

const count = x => x === undefined ? null : +x;
const length = iso => { const [, d, h, m, s] = iso.match(/P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/).map(x => +x || 0); return d * 86400 + h * 3600 + m * 60 + s; };
const plain = t => t.split('\n')[0].toLowerCase().replace(/\(part \d+\/\d+\)|part \d+\/\d+/g, '').replace(/[^\p{L}\p{N}_]+/gu, ' ').trim();
const part = t => (t.match(/part (\d+\/\d+)/i) || [])[1] || '';

function bufferNumbers(p) {
  const m = Object.fromEntries((p.metrics || []).map(x => [x.type, x.value])), at = p.metricsUpdatedAt && new Date(p.metricsUpdatedAt);
  // zeros before Buffer has asked the network once after the post went out mean "no data", not zero
  if (!Object.values(m).some(Boolean) && (!at || at - new Date(p.sentAt) < HOUR / 2)) return null;
  return { views: m.views ?? null, impressions: p.channelService === 'facebook' ? m.impressions ?? null : null, reach: m.reach || null,
    likes: m.likes ?? m.reactions ?? null, comments: m.comments ?? null, shares: m.shares ?? null, saves: m.saves ?? null, avg_s: m.averageTimeWatched || null };
}
function thin(points) {
  const keep = new Map(), zone = new Intl.DateTimeFormat('sv', { timeZone: 'Europe/Belgrade', dateStyle: 'short', timeStyle: 'short' });
  for (const p of points) keep.set(zone.format(new Date(p[0])).slice(0, NOW - new Date(p[0]) < 3 * DAY ? 13 : 10), p);
  return [...keep.values()];
}
function growth(points, published, days, slack) {
  const target = NOW - days * DAY, last = points.at(-1);
  if (new Date(published) >= target) return [last[1], published];
  const base = points.slice(1).filter(p => new Date(p[0]) <= target).at(-1);      // the first point is the zero at publishing
  return base && target - new Date(base[0]) <= slack ? [last[1] - base[1], base[0]] : null;
}
// Which video a new post belongs to: a known id, the same title, or the same part (or none) within three hours
function find(channel, keys, e) {
  if (keys[e.id]) return keys[e.id];
  const own = channel.videos.find(v => Object.values(v.nets).some(p => p.id === e.id));
  if (own) return own.key;
  const free = channel.videos.filter(v => !v.nets[e.net]);
  return (free.find(v => plain(v.title) === plain(e.title))
    || (e.length > 180 ? null : free.find(v => !(v.length > 180) && part(v.title) === part(e.title) && Math.abs(new Date(v.published) - new Date(e.published)) < 3 * HOUR))
    || { key: e.id }).key;
}
function put(channel, keys, e) {
  const key = find(channel, keys, e);
  let v = channel.videos.find(x => x.key === key);
  if (!v) channel.videos.push(v = { key, title: e.title, published: e.published, length: null, image: null, nets: {} });
  if (e.published < v.published) v.published = e.published;
  if (e.net === 'youtube') Object.assign(v, { title: e.title, length: e.length, image: `https://i.ytimg.com/vi/${e.id}/mqdefault.jpg` });
  const old = v.nets[e.net], size = n => Math.max(n?.views || 0, n?.impressions || 0);
  if (old && old.id !== e.id && size(old.n) >= size(e.n)) return;                 // the same video posted twice: the bigger one counts
  const post = { id: e.id, url: e.url, at: e.at, published: e.published, n: e.n || (old?.id === e.id ? old.n : null), points: old?.id === e.id ? old.points : [], d1: null, d7: null };
  // YouTube watch time needs a sign-in, so the last known value stays
  if (e.net === 'youtube' && old?.n) for (const f of ['shares', 'avg_s', 'avg_pct', 'subs']) post.n[f] ??= old.n[f];
  const value = e.n && (e.net === 'facebook' ? e.n.impressions : e.n.views);
  if (value !== null && value !== undefined && e.n) {
    if (!post.points.length) post.points = [[e.published, 0]];
    if (new Date(e.at) > new Date(post.points.at(-1)[0])) post.points = [post.points[0], ...thin([...post.points.slice(1), [e.at, value]])];
  }
  if (post.points.length > 1) { post.d1 = growth(post.points, e.published, 1, 18 * HOUR); post.d7 = growth(post.points, e.published, 7, 60 * HOUR); }
  v.nets[e.net] = post;
}

const { salt, value: state } = await open(fs.readFileSync(FILE), PAGE_PASSWORD);  // a wrong password stops here, before any change
// follower counts no source gives, written by hand: {"channel key": {"network": [count, "day"]}}
let byHand = {}, badHand = false;
try { byHand = JSON.parse(FOLLOWERS || '{}'); } catch { badHand = true; }
await Promise.all(state.channels.map(async (c, i) => {
  const errors = badHand ? ['Pratioci: neispravan upis'] : [];
  c.followers = { ...c.followers, ...byHand[c.key] };
  const due = NOW - new Date(c.bufferAt || 0) > 55 * 60e3;
  const [tube, posts] = await Promise.allSettled([uploads(c.youtube), due ? sent(process.env[`BUFFER_KEY_${i + 1}`]) : null]);
  if (tube.status === 'fulfilled') {
    c.subscribers = tube.value.subscribers; c.youtubeAt = NOW.toISOString();
    for (const v of tube.value.videos) put(c, state.keys, { id: v.id, net: 'youtube', title: v.snippet.title, published: v.snippet.publishedAt, at: c.youtubeAt,
      url: `https://www.youtube.com/watch?v=${v.id}`, length: length(v.contentDetails.duration),
      n: { views: count(v.statistics.viewCount), likes: count(v.statistics.likeCount), comments: count(v.statistics.commentCount) } });
  } else errors.push(tube.reason.message);
  if (posts.status === 'fulfilled' && posts.value) {
    c.bufferAt = NOW.toISOString();
    for (const p of posts.value) if (state.keys[p.id] || /\/reel\/|\/video\//.test(p.externalLink || ''))
      put(c, state.keys, { id: p.id, net: p.channelService, title: (p.text || '').split('\n')[0], published: p.sentAt, at: p.metricsUpdatedAt, url: p.externalLink, length: null, n: bufferNumbers(p) });
  } else if (posts.status === 'rejected') errors.push(posts.reason.message);
  // between two Buffer reads its last error stays visible
  c.errors = due ? errors : [...errors, ...(c.errors || []).filter(e => e.startsWith('Buffer'))];
  c.videos.sort((a, b) => a.published < b.published ? 1 : -1);
}));
state.at = NOW.toISOString();
fs.writeFileSync(FILE, await seal(state, PAGE_PASSWORD, salt));
console.log('videos', state.channels.map(c => c.videos.length).join(' '), '| errors', state.channels.map(c => c.errors.length).join(' '));
