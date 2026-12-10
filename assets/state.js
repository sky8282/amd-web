export const allItemsStore = new Map();
export let allSearchResults = [], filteredSearchResults = [];
export let historyMap = new Map();
export let artistModalPaginationState = {};

export const moduleStates = {
    conductors: { currentPage: 0, hasMore: true, isLoading: false, isInitiated: false },
    orchestras: { currentPage: 0, hasMore: true, isLoading: false, isInitiated: false },
    sopranos: { currentPage: 0, hasMore: true, isLoading: false, isInitiated: false },
    mezzosopranos: { currentPage: 0, hasMore: true, isLoading: false, isInitiated: false },
    'top-100-albums': { currentPage: 0, hasMore: true, isLoading: false, isInitiated: false }
};

export const ICONS = {
    copy: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z"></path></svg>',
    check: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"></path></svg>',
    download: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/></svg>',
    tracklist: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M3 18h18v-2H3v2zm0-5h18v-2H3v2zm0-7v2h18V6H3z"></path></svg>',
    play: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>',
    pause: '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"></path></svg>',
    book: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-5 14H7v-2h7v2zm3-4H7v-2h10v2zm0-4H7V7h10v2z"/></svg>'
};

export let pdfCache = {};
export let pdfProxy = true;
export function setPdfCache(cache) { pdfCache = cache; }
export function setPdfProxy(proxy) { pdfProxy = proxy; }

export const ITEMS_PER_LOAD = 30;
export function setAllSearchResults(results) {
    allSearchResults = results;
}
export function setFilteredSearchResults(results) {
    filteredSearchResults = results;
}
export function setHistoryMap(newMap) {
    historyMap = newMap;
}
export function setArtistModalPaginationState(newState) {
    artistModalPaginationState = newState;
}
export function normalizeName(name) {
    if (typeof name !== 'string') return '';
    return name.toLowerCase().replace(/\(deluxe edition\)|\(remastered\)|\(explicit\)|\(clean\)|\[.*?\]/g, '').replace(/\s+/g, ' ').trim();
}
export function getStableItemId(item) {
    if (!item || !item.id || !item.source) return null;
    return `${item.source}-${item.id}`;
}
export function storeItems(items) {
    if (!Array.isArray(items)) return;
    items.forEach(item => {
        if (item && item.id && item.source) {
            allItemsStore.set(getStableItemId(item), item);
        }
    });
    while (allItemsStore.size > 1000) {
        allItemsStore.delete(allItemsStore.keys().next().value);
    }
}