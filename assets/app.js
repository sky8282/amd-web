import * as api from './api.js?v=0.0.2';
import * as ui from './ui.js';
import * as state from './state.js';
import * as modals from './modals.js';

const mainContainer = document.getElementById('mainContainer');
const searchView = document.getElementById('searchView');
let artistDetailView = document.getElementById('artistDetailView');
if (!artistDetailView && mainContainer) {
    artistDetailView = document.createElement('div');
    artistDetailView.id = 'artistDetailView';
    artistDetailView.style.display = 'none';
    mainContainer.appendChild(artistDetailView);
}
const searchInput = document.getElementById('searchInput');
const searchResultsContainer = document.getElementById('search-results-container');
const searchResultsWall = document.getElementById('search-results-wall');
const loadingIndicator = document.getElementById('loading-indicator');
const filterContainer = document.querySelector('.filter-container');
const homepageTabContainer = document.getElementById('homepageTabContainer');

let displayedItemsCount = 0;
let isLoadingMore = false;
let artistNavStack = [];
let artistForwardStack = [];
let currentArtistPagination = null;
let currentSearchQuery = '';
let currentSearchOffset = 0;
let isFetchingSearch = false;
let hasMoreSearchResults = true;
let serverDefaultRegions = ['us'];
const moduleLoadSeq = {};
const storefrontLangMap = new Map();
const langDisplayNames = typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['zh-CN'], { type: 'language' })
    : null;

function formatLangTagLabel(tag) {
    if (!langDisplayNames) return tag;
    try {
        const name = langDisplayNames.of(tag);
        return name && name !== tag ? `${tag} (${name})` : tag;
    } catch (e) {
        return tag;
    }
}

async function loadStorefrontsData() {
    if (storefrontLangMap.size > 0) return;
    for (const url of ['/assets/storefronts.json', '/v1/storefronts']) {
        try {
            const resp = await fetch(url);
            if (!resp.ok) continue;
            const json = await resp.json();
            const list = Array.isArray(json?.data) ? json.data : [];
            if (list.length > 0) {
                list.forEach(sf => {
                    const id = String(sf?.id || '').trim().toLowerCase();
                    const attr = sf?.attributes || {};
                    if (id) {
                        storefrontLangMap.set(id, {
                            name: attr.name || id.toUpperCase(),
                            defaultLanguageTag: attr.defaultLanguageTag || '',
                            supportedLanguageTags: Array.isArray(attr.supportedLanguageTags) ? attr.supportedLanguageTags : []
                        });
                    }
                });
                updateMetaLangPlaceholder();
                return;
            }
        } catch (e) {}
    }
}

function getCurrentRegionLangTooltip() {
    const sf = api.getCurrentRegion().toLowerCase();
    const info = storefrontLangMap.get(sf);
    if (!info) {
        return `当前区域: ${sf.toUpperCase()}\n暂无该区域的原生支持语言数据`;
    }
    const defTag = info.defaultLanguageTag;
    const tags = info.supportedLanguageTags || [];
    const lines = [
        `当前区域: ${sf.toUpperCase()} (${info.name})`,
        '原生支持语言:'
    ];
    tags.forEach(tag => {
        const label = formatLangTagLabel(tag);
        lines.push(`• ${label}${tag === defTag ? ' [默认]' : ''}`);
    });
    lines.push('留空或输入不支持的语言将回退到原生默认语言');
    return lines.join('\n');
}

function updateMetaLangPlaceholder() {
    const input = document.getElementById('set_meta_lang');
    if (!input) return;
    const sf = api.getCurrentRegion().toLowerCase();
    const info = storefrontLangMap.get(sf);
    if (info && info.supportedLanguageTags.length > 0) {
        input.placeholder = info.supportedLanguageTags.join(', ');
    } else {
        input.placeholder = '留空跟随默认';
    }
    resizeAutoFitInput(input);
}

const AUTO_FIT_INPUT_IDS = [
    'downloadThreadCount',
    'set_m3u8_segments',
    'set_meta_lang',
    'set_cover_res',
    'set_save_lyrics',
    'set_embed_lyrics',
    'set_lyric_lang'
];
let autoFitMeasureCtx = null;

function resizeAutoFitInput(input) {
    if (!input) return;
    if (!autoFitMeasureCtx) {
        autoFitMeasureCtx = document.createElement('canvas').getContext('2d');
    }
    const cs = getComputedStyle(input);
    autoFitMeasureCtx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const text = String(input.value || input.placeholder || '');
    const textWidth = text ? autoFitMeasureCtx.measureText(text).width : 0;
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const borderX = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const container = input.closest('.settings-pane') || input.parentElement;
    const containerMax = container && container.clientWidth > 0 ? container.clientWidth : 0;
    const mainMax = mainContainer && mainContainer.clientWidth > 0 ? mainContainer.clientWidth : window.innerWidth;
    const limitW = containerMax > 0 ? Math.min(containerMax, mainMax) : mainMax;
    const rawW = Math.max(28, Math.ceil(textWidth + padX + borderX + 4));
    const finalW = limitW > 0 ? Math.min(rawW, limitW) : rawW;
    input.style.width = `${finalW}px`;
}

function resizeAllAutoFitInputs() {
    AUTO_FIT_INPUT_IDS.forEach(id => {
        resizeAutoFitInput(document.getElementById(id));
    });
}

function switchToConductorsModule() {
    const moduleDropdown = document.getElementById('moduleDropdown');
    const moduleTrigger = moduleDropdown ? moduleDropdown.querySelector('.module-dropdown-trigger') : null;
    if (moduleTrigger) {
        moduleTrigger.textContent = '指挥';
        moduleTrigger.dataset.target = 'conductors-section';
        moduleDropdown.classList.remove('open');
        moduleTrigger.click();
    }
}

function getStoredCompatRegions() {
    const key = (localStorage.getItem('set_compat_api_key') || '').trim();
    if (!key) return [];
    try {
        const parsed = JSON.parse(localStorage.getItem('set_compat_regions') || '[]');
        if (Array.isArray(parsed)) {
            return parsed.map(s => String(s).trim().toLowerCase()).filter(Boolean);
        }
    } catch (e) {}
    return [];
}

const detailsObserver = new IntersectionObserver((entries, observer) => {
    const visibleElements = entries.filter(e => e.isIntersecting).map(e => e.target);
    if (visibleElements && visibleElements.length > 0) {
        visibleElements.forEach(el => observer.unobserve(el));
        setTimeout(() => fetchDetailsInParallel(visibleElements), 50); 
    }
}, { rootMargin: '100px' });

function getArtistTopBarHTML() {
    const backDisabled = artistNavStack.length === 0 ? ' disabled' : '';
    const forwardDisabled = artistForwardStack.length === 0 ? ' disabled' : '';
    return '\x3cdiv class="artist-detail-top-bar">' +
        '\x3cbutton type="button" class="artist-back-btn" title="上一页"' + backDisabled + '>' +
            '\x3csvg viewBox="0 0 24 24" width="20" height="20">' +
                '\x3cpath d="M15 18l-6-6 6-6" fill="none" stroke="currentColor" stroke-width="2"/>' +
            '\x3c/svg>' +
        '\x3c/button>' +
        '\x3cbutton type="button" class="artist-home-btn" title="主页">' +
            '\x3csvg viewBox="0 0 24 24" width="20" height="20">' +
                '\x3cpath d="M3 11.5L12 4l9 7.5" fill="none" stroke="currentColor" stroke-width="2"/>' +
                '\x3cpath d="M5.5 10.5V20h13v-9.5M9.5 20v-6h5v6" fill="none" stroke="currentColor" stroke-width="2"/>' +
            '\x3c/svg>' +
        '\x3c/button>' +
        '\x3cbutton type="button" class="artist-forward-btn" title="下一页"' + forwardDisabled + '>' +
            '\x3csvg viewBox="0 0 24 24" width="20" height="20">' +
                '\x3cpath d="M9 18l6-6-6-6" fill="none" stroke="currentColor" stroke-width="2"/>' +
            '\x3c/svg>' +
        '\x3c/button>' +
    '\x3c/div>';
}

async function showSimilarAlbumsPage(item) {
    artistForwardStack = [];
    if (artistNavStack.length >= 10) artistNavStack.shift();
    if (artistDetailView.style.display !== 'none') {
        artistNavStack.push({
            view: 'artist',
            scrollY: window.scrollY,
            html: artistDetailView.innerHTML,
            pagination: currentArtistPagination
        });
    } else {
        artistNavStack.push({
            view: 'search',
            scrollY: window.scrollY
        });
        searchView.style.display = 'none';
        artistDetailView.style.display = 'block';
    }

    window.scrollTo({ top: 0, behavior: 'instant' });

    const itemName = item.name || item.title || '未知';
    artistDetailView.innerHTML =
        getArtistTopBarHTML() +
        '\x3cdiv style="color: var(--text-secondary); text-align: center; padding: 40px;">正在加载 ( ' + itemName + ' ) 的相似专辑\x3cspan class="loading-dots">\x3c/span>\x3c/div>';

    try {
        const sfMatch = typeof item.source === 'string' ? item.source.match(/^apple_([a-z]{2})(?:_|$)/i) : null;
        const sf = sfMatch ? sfMatch[1].toLowerCase() : api.getCurrentRegion();
        const metaLang = api.getMetaLang();
        const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
        const response = await fetch(`/api/similar_albums/${sf}/${item.id}?offset=0${langParam}`);
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const data = await response.json();

        let relatedArtistsMap = new Map();
        if (data.items) {
            data.items.forEach(album => {
                if (album.artists && Array.isArray(album.artists)) {
                    album.artists.forEach(a => {
                        if (a.id && !(a.source && a.source.includes('_label'))) {
                            relatedArtistsMap.set(a.id, a);
                        }
                    });
                }
            });
        }
        const relatedArtists = Array.from(relatedArtistsMap.values()).slice(0, 48);

        currentArtistPagination = {
            artistId: item.id,
            source: sf,
            albums: { next: data.next_offset || null, isLoading: false, localPending: [] },
            singles: { next: null, isLoading: false, localPending: [] },
            playlists: { next: null, isLoading: false, localPending: [] },
            videos: { next: null, isLoading: false },
            related_artists: { next: null, isLoading: false, localPending: [] }
        };

        const placeholderImg = "/assets/ipod.jpg";
        let imageUrl = item.coverUrl || placeholderImg;
        if (imageUrl.includes('{w}')) {
            imageUrl = imageUrl.replace('{w}x{h}bb.{f}', '300x300.jpg').replace('{w}x{h}', '300x300').replace('{c}', '').replace('{f}', 'jpg');
        }

        artistDetailView.innerHTML =
            getArtistTopBarHTML() +
            '\x3cdiv class="artist-modal-header">' +
                '\x3cimg src="' + imageUrl + '" onerror="this.onerror=null;this.src=\'' + placeholderImg + '\';">' +
                '\x3cdiv class="artist-modal-info">' +
                    '\x3ch1>' + itemName + ' 的相似专辑\x3c/h1>' +
                    '\x3cp>相似专辑...\x3c/p>' +
                '\x3c/div>' +
            '\x3c/div>' +
            '\x3cdiv class="artist-modal-body">\x3c/div>';

        const bodyEl = artistDetailView.querySelector('.artist-modal-body');
        
        let albums = data.items || [];
        if (albums.length > 24) {
            currentArtistPagination.albums.localPending = albums.slice(24);
            albums = albums.slice(0, 24);
        }
        
        const sections = [
            { key: 'albums', title: '专辑', items: albums },
            { key: 'related_artists', title: '相似艺人', items: relatedArtists }
        ];

        const allElementsNeedingDetails = [];
        const fragment = document.createDocumentFragment();

        sections.forEach(sec => {
            let items = sec.items;
            if (items && items.length > 0) {
                state.storeItems(items);
                const h2 = document.createElement('h2');
                h2.textContent = sec.title;
                fragment.appendChild(h2);

                const grid = document.createElement('div');
                grid.className = 'artist-modal-grid';
                grid.id = 'artist-modal-grid-' + sec.key;
                fragment.appendChild(grid);

                const elementsNeedingDetails = ui.renderCoverWall(items, grid, true);
                allElementsNeedingDetails.push(...elementsNeedingDetails);

                const workState = currentArtistPagination[sec.key];
                if (workState && (workState.next || (workState.localPending && workState.localPending.length > 0))) {
                    const moreWrap = document.createElement('div');
                    moreWrap.className = 'artist-load-more-wrap';
                    moreWrap.id = 'artist-more-wrap-' + sec.key;

                    const moreBtn = document.createElement('button');
                    moreBtn.type = 'button';
                    moreBtn.className = 'artist-load-more-btn';
                    moreBtn.id = 'artist-more-btn-' + sec.key;
                    moreBtn.dataset.workType = sec.key;
                    moreBtn.dataset.isSimilar = 'true';
                    moreBtn.textContent = '点击加载更多';

                    moreWrap.appendChild(moreBtn);
                    fragment.appendChild(moreWrap);
                }
            }
        });
        
        bodyEl.appendChild(fragment);

        if (allElementsNeedingDetails && allElementsNeedingDetails.length > 0) {
            allElementsNeedingDetails.forEach(el => detailsObserver.observe(el));
        }
    } catch (error) {
        artistDetailView.innerHTML =
            getArtistTopBarHTML() +
            '\x3cdiv style="color: var(--red-color); text-align: center; padding: 40px;">加载相似专辑失败...\x3c/div>';
    }
}

function updateArtistNavButtons() {
    const backBtn = artistDetailView.querySelector('.artist-back-btn');
    const forwardBtn = artistDetailView.querySelector('.artist-forward-btn');
    if (backBtn) backBtn.disabled = artistNavStack.length === 0;
    if (forwardBtn) forwardBtn.disabled = artistForwardStack.length === 0;
}

async function fetchAndAppendSearchResults() {
    if (isFetchingSearch || !hasMoreSearchResults) return;
    isFetchingSearch = true;
    if (loadingIndicator) loadingIndicator.style.display = 'block';

    try {
        const sf = api.getCurrentRegion();
        const metaLang = api.getMetaLang();
        const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
        const response = await fetch('/api/search?q=' + encodeURIComponent(currentSearchQuery) + '&sf=' + encodeURIComponent(sf) + '&offset=' + currentSearchOffset + langParam);
        if (!response.ok) throw new Error('搜索失败');
        const newResults = await response.json();

        if (newResults.length > 0) {
            newResults.forEach(item => {
                if (item.type === 'station' || (item.rawUrl && item.rawUrl.includes('/station/'))) {
                    item.artist = 'Apple Music Station';
                }
            });
            let uniqueNew = [];
            if (currentSearchOffset === 0) {
                state.setAllSearchResults(newResults);
                uniqueNew = newResults;
            } else {
                const seen = new Set(state.allSearchResults.map(item => item.id));
                uniqueNew = newResults.filter(item => !seen.has(item.id));
                const combined = state.allSearchResults.concat(uniqueNew);
                state.setAllSearchResults(combined);
            }

            if (uniqueNew.length > 0) {
                state.storeItems(uniqueNew);
                currentSearchOffset += 25;
                applyFilterAndRender(currentSearchOffset === 25);
                
                if (document.documentElement.scrollHeight <= window.innerHeight + 300 && hasMoreSearchResults) {
                    fetchAndAppendSearchResults();
                }
            } else {
                hasMoreSearchResults = false;
            }
        } else {
            hasMoreSearchResults = false;
            if (currentSearchOffset === 0) {
                searchResultsWall.innerHTML = `\x3cp style="color: var(--text-secondary); text-align: center; grid-column: 1 / -1;">无结果\x3c/p>`;
            }
        }
    } catch (error) {
        if (currentSearchOffset === 0) {
            searchResultsWall.innerHTML = `\x3cp style="color: var(--red-color); text-align: center; grid-column: 1 / -1;">无结果或请求出错，请检查输入或网络\x3c/p>`;
        }
        hasMoreSearchResults = false;
    } finally {
        isFetchingSearch = false;
        if (loadingIndicator) {
            loadingIndicator.style.display = hasMoreSearchResults ? 'block' : 'none';
        }
    }
}

async function doSearch() {
    const query = searchInput.value.trim();
    if (query.length < 2) { alert('请输入至少两个字符...'); return; }

    homepageTabContainer.style.display = 'none';
    document.querySelectorAll('.module-section').forEach(sec => sec.style.display = 'none');
    searchResultsContainer.style.display = 'block';
    filterContainer.style.display = 'block';

    const regionControlWrap = document.getElementById('regionControlWrap');
    const stationTab = filterContainer.querySelector('.type-tab[data-filter="station"]');
    if (regionControlWrap && stationTab && regionControlWrap.parentElement !== stationTab.parentElement) {
        stationTab.insertAdjacentElement('afterend', regionControlWrap);
    }
    
    state.setAllSearchResults([]);
    searchResultsWall.innerHTML = `\x3cp style="color: var(--text-secondary); text-align: center; grid-column: 1 / -1;">正在加载搜索结果，请等待\x3cspan class="loading-dots">\x3c/span>\x3c/p>`;

    currentSearchQuery = query;
    currentSearchOffset = 0;
    hasMoreSearchResults = true;

    await fetchAndAppendSearchResults();
}

function applyFilterAndRender(isReset = true) {
    const activeTypeNodes = document.querySelectorAll('.filter-tabs .type-tab.active');
    const activeTypes = Array.from(activeTypeNodes).map(node => node.dataset.filter);
    const currentSource = `apple_${api.getCurrentRegion()}`;
    
    let tempResults = state.allSearchResults.filter(item => item.source === currentSource || (item.source && item.source.startsWith('apple')));
    
    if (activeTypes.length > 0) {
        tempResults = tempResults.filter(item => activeTypes.includes(item.type));
    }

    state.setFilteredSearchResults(tempResults);
    
    if (isReset) {
        searchResultsWall.innerHTML = '';
        displayedItemsCount = 0;
    }
    loadMoreItems();
}

async function fetchDetailsInParallel(elementsNeedingDetails) {
    if (!elementsNeedingDetails || elementsNeedingDetails.length === 0) return;
    const CONCURRENCY_LIMIT = 5;
    const tasks = [...elementsNeedingDetails];

    const worker = async () => {
        while (tasks.length > 0) {
            const element = tasks.shift();
            if (!element) continue;
            const item = state.allItemsStore.get(element.dataset.stableId);
            if (!item) continue;
            try {
                let updatedItem = item;
                if ((item.type === 'album' || item.type === 'playlist' || item.type === 'video' || item.type === 'song' || item.type === 'station') && (!item.audioTraits || item.audioTraits.length === 0 || !item.trackCount || !item.artists || item.artists.length === 0 || item.artists.some(a => !a.id))) {
                    const richData = await api.getAlbumDetails(item);
                    if (richData && !richData.error) {
                        updatedItem = { ...item, ...richData };
                    }
                }
                        
                state.allItemsStore.set(element.dataset.stableId, updatedItem);
                element.innerHTML = ui.createCoverItemHTML(updatedItem);
            } catch (e) {
                console.error(e);
            }
        }
    };

    const workerPromises = [];
    for (let i = 0; i < Math.min(CONCURRENCY_LIMIT, elementsNeedingDetails.length); i++) {
        workerPromises.push(worker());
    }
    await Promise.all(workerPromises);
}

function loadMoreItems() {
    if (isLoadingMore) return;
    isLoadingMore = true;
    if (loadingIndicator) loadingIndicator.style.display = 'block';

    const start = displayedItemsCount;
    const end = start + state.ITEMS_PER_LOAD;
    const itemsToLoad = state.filteredSearchResults.slice(start, end);

    if (itemsToLoad.length > 0) {
        const elementsNeedingDetails = ui.renderCoverWall(itemsToLoad, searchResultsWall, true);
        if (elementsNeedingDetails && elementsNeedingDetails.length > 0) {
            elementsNeedingDetails.forEach(el => detailsObserver.observe(el));
        }
        displayedItemsCount += itemsToLoad.length;
    }

    if (displayedItemsCount >= state.filteredSearchResults.length) {
        if (loadingIndicator) loadingIndicator.style.display = 'none';
    }
    
    isLoadingMore = false;
}

async function loadModulePage(moduleKey, page = 1) {
    if (!state.moduleStates[moduleKey]) {
        state.moduleStates[moduleKey] = { currentPage: 0, hasMore: true, isLoading: false };
    }
    const moduleState = state.moduleStates[moduleKey];
    if (moduleState.isLoading || !moduleState.hasMore) return;

    const reqSeq = (moduleLoadSeq[moduleKey] = (moduleLoadSeq[moduleKey] || 0) + 1);
    moduleState.isLoading = true;
    const loadingIndicator = document.getElementById(`${moduleKey}-loading-indicator`);
    if (loadingIndicator) loadingIndicator.style.display = 'block';

    const wallElement = document.getElementById(`${moduleKey}-wall`);
    const moduleName = document.getElementById(`${moduleKey}-section`).dataset.moduleName;
    let fellBackToConductors = false;

    try {
        const data = await api.fetchModulePageData(moduleKey, page);
        if (reqSeq !== moduleLoadSeq[moduleKey]) return;

        if (page === 1 && wallElement.innerHTML.includes('正在加载')) {
            wallElement.innerHTML = '';
        }

        if (data.items && data.items.length > 0) {
            state.storeItems(data.items);
            const elementsNeedingDetails = ui.renderCoverWall(data.items, wallElement, true);
            if (elementsNeedingDetails && elementsNeedingDetails.length > 0) {
                elementsNeedingDetails.forEach(el => detailsObserver.observe(el));
            }

            moduleState.currentPage = page;
            moduleState.hasMore = data.has_more;
        } else {
            moduleState.hasMore = false;
            if (page === 1) {
                if (moduleKey === 'latest' && searchResultsContainer.style.display === 'none') {
                    wallElement.innerHTML = '';
                    delete state.moduleStates['latest'];
                    fellBackToConductors = true;
                    switchToConductorsModule();
                } else {
                    wallElement.innerHTML = `<p style="color: var(--text-secondary); text-align: center; grid-column: 1 / -1;">${moduleName} 加载失败 </p>`;
                }
            }
        }
    } catch (error) {
        if (reqSeq !== moduleLoadSeq[moduleKey]) return;
        moduleState.hasMore = false;
        if (page === 1) {
            if (moduleKey === 'latest' && searchResultsContainer.style.display === 'none') {
                wallElement.innerHTML = '';
                delete state.moduleStates['latest'];
                fellBackToConductors = true;
                switchToConductorsModule();
            } else {
                wallElement.innerHTML = `<p style="color: var(--red-color); text-align: center; grid-column: 1 / -1;">${moduleName} 加载失败</p>`;
            }
        }
    } finally {
        if (reqSeq !== moduleLoadSeq[moduleKey]) return;
        moduleState.isLoading = false;
        if (loadingIndicator) {
            loadingIndicator.style.display = moduleState.hasMore ? 'block' : 'none';
        }
        if (!fellBackToConductors && moduleState.hasMore && document.documentElement.scrollHeight <= window.innerHeight + 300) {
            loadModulePage(moduleKey, moduleState.currentPage + 1);
        }
    }
}

async function showCollectionPage(mutToken) {
    artistForwardStack = [];
    artistNavStack.push({
        view: 'search',
        scrollY: window.scrollY
    });
    searchView.style.display = 'none';
    artistDetailView.style.display = 'block';
    window.scrollTo({ top: 0, behavior: 'instant' });

    artistDetailView.innerHTML = getArtistTopBarHTML() +
        '\x3cdiv style="color: var(--text-secondary); text-align: center; padding: 40px;">正在获取个人收藏\x3cspan class="loading-dots">\x3c/span>\x3c/div>';

    try {
        const metaLang = api.getMetaLang();
        const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
        const [response, recResponse] = await Promise.all([
            fetch('/api/collection?mut=' + encodeURIComponent(mutToken) + langParam),
            fetch('/api/recommendations?mut=' + encodeURIComponent(mutToken) + langParam).catch(() => null)
        ]);

        if (!response.ok) throw new Error('HTTP ' + response.status);
        const rawAlbums = await response.json();

        const currentSource = `apple_${api.getCurrentRegion()}`;
        let personalStations = [];
        let favoriteArtistStations = [];

        if (recResponse && recResponse.ok) {
            const recData = await recResponse.json();
            const stationMap = new Map();
            let seeAllUrl = '';
            const favoriteList = new Set();

            const scanNode = (node) => {
                if (!node) return;
                if (Array.isArray(node)) {
                    node.forEach(scanNode);
                } else if (typeof node === 'object') {
                    if (node.type === 'personal-recommendation' && node.attributes && node.attributes.kind === 'your-favorites') {
                        if (node.relationships && node.relationships.contents && node.relationships.contents.href) {
                            seeAllUrl = node.relationships.contents.href;
                        }
                        if (node.relationships && node.relationships.contents && node.relationships.contents.data) {
                            const contents = node.relationships.contents.data;
                            (Array.isArray(contents) ? contents : [contents]).forEach(st => {
                                if (st.type === 'stations' || st.type === 'station') {
                                    favoriteList.add(st.id);
                                }
                            });
                        }
                    }
                    
                    if (node.type === 'stations' || node.type === 'station') {
                        if (node.id) {
                            if (!stationMap.has(node.id)) {
                                stationMap.set(node.id, { ...node });
                            } else {
                                const existing = stationMap.get(node.id);
                                if (node.attributes) existing.attributes = { ...existing.attributes, ...node.attributes };
                                if (node.meta) existing.meta = { ...existing.meta, ...node.meta };
                            }
                        }
                    }
                    Object.values(node).forEach(scanNode);
                }
            };
            
            scanNode(recData);

            if (seeAllUrl) {
                try {
                    const sf = api.getCurrentRegion();
                    const cleanUrl = seeAllUrl.startsWith('/v1/') ? `https://amp-api.music.apple.com${seeAllUrl}` : seeAllUrl;
                    if (!cleanUrl.includes('/me/recommendations/')) {
                        const proxyUrl = `/api/parse?q=${encodeURIComponent(cleanUrl)}&lightweight=1&sf=${sf}&mut=${encodeURIComponent(mutToken)}`;
                    
                        const seeAllResponse = await fetch(proxyUrl);
                        if (seeAllResponse.ok) {
                            const seeAllData = await seeAllResponse.json();
                            if (seeAllData && seeAllData.tracks) {
                                seeAllData.tracks.forEach(st => {
                                    if (st.type === 'stations' || st.type === 'station') {
                                        favoriteList.add(st.id);
                                        if (!stationMap.has(st.id)) {
                                            stationMap.set(st.id, { ...st });
                                        } else {
                                            const existing = stationMap.get(st.id);
                                            if (st.attributes) existing.attributes = { ...existing.attributes, ...st.attributes };
                                        }
                                    }
                                });
                            }
                        }
                    }
                } catch (e) {
                    console.error("Failed to fetch seeAllUrl:", e);
                }
            }

            stationMap.forEach((item) => {
                const isFavorite = favoriteList.has(item.id) || (item.meta && item.meta.reason && item.meta.reason.stringForDisplay && item.meta.reason.stringForDisplay.includes('喜爱'));
                const attr = item.attributes || {};
                let cover = (attr.artwork?.url || item.artwork?.url || item.artwork || item.coverUrl || '').replace('{w}x{h}bb.{f}', '300x300.jpg').replace('{w}x{h}', '300x300').replace('{c}', '').replace('{f}', 'jpg') || '/assets/ipod.jpg';
                
                let displayArtist = attr.artistName || item.artistName || item.artist || 'Apple Music Station';
                if (isFavorite && item.meta && item.meta.reason && item.meta.reason.stringForDisplay) {
                    displayArtist = item.meta.reason.stringForDisplay;
                }
                
                const formatted = {
                    id: item.id,
                    name: attr.name || item.name || item.title || '电台',
                    artist: displayArtist,
                    artists: [{ id: '', name: displayArtist, source: currentSource }],
                    coverUrl: cover,
                    type: 'station',
                    source: currentSource,
                    rawUrl: attr.url || item.href || item.url || item.rawUrl || '',
                    trackCount: 1,
                    audioTraits: ['lossless']
                };
                
                if (isFavorite) {
                    favoriteArtistStations.push(formatted);
                } else {
                    personalStations.push(formatted);
                }
            });
        }

        const formattedAlbums = rawAlbums.map(a => {
            let cover = a.artwork || '';
            if (cover.startsWith('http')) {
                cover = cover.replace('{w}x{h}bb.{f}', '300x300.jpg').replace('{w}x{h}', '300x300').replace('{c}', '').replace('{f}', 'jpg');
            }
            return {
                id: a.id,
                name: a.name,
                artist: a.artistName,
                artists: [{ id: '', name: a.artistName, source: currentSource }],
                coverUrl: cover,
                type: 'album',
                source: currentSource,
                rawUrl: a.url,
                trackCount: 0,
                releaseDate: a.releaseDate,
                contentRating: a.contentRating
            };
        });
        
        formattedAlbums.sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
        state.storeItems([...personalStations, ...favoriteArtistStations, ...formattedAlbums]);

        currentArtistPagination = {
            artistId: 'collection',
            source: currentSource,
            collection: { next: null, isLoading: false, localPending: [] },
            personal: { next: null, isLoading: false, localPending: [] },
            favorite: { next: null, isLoading: false, localPending: [] }
        };

        artistDetailView.innerHTML = getArtistTopBarHTML() +
            '\x3cdiv class="artist-modal-header">' +
                '\x3cimg src="/assets/ipod.jpg" onerror="this.onerror=null;this.src=\'/assets/ipod.jpg\';">' +
                '\x3cdiv class="artist-modal-info">' +
                    '\x3ch1>个人收藏\x3c/h1>' +
                    '\x3cp>共 ' + formattedAlbums.length + ' 张专辑\x3c/p>' +
                '\x3c/div>' +
            '\x3c/div>' +
            '\x3cdiv class="artist-modal-body">\x3c/div>';

        const bodyEl = artistDetailView.querySelector('.artist-modal-body');
        const sections = [
            { key: 'collection', title: '收藏专辑', items: formattedAlbums },
            { key: 'personal', title: '个人电台', items: personalStations },
            { key: 'favorite', title: '喜爱艺人的电台', items: favoriteArtistStations }
        ];

        const allElementsNeedingDetails = [];
        const fragment = document.createDocumentFragment();

        sections.forEach(sec => {
            let items = sec.items || [];
            if (items.length > 0) {
                if (items.length > 24) {
                    currentArtistPagination[sec.key].localPending = items.slice(24);
                    items = items.slice(0, 24);
                }

                const h2 = document.createElement('h2');
                h2.textContent = sec.title;
                fragment.appendChild(h2);

                const grid = document.createElement('div');
                grid.className = 'artist-modal-grid';
                grid.id = 'artist-modal-grid-' + sec.key;
                fragment.appendChild(grid);

                const elementsNeedingDetails = ui.renderCoverWall(items, grid, true);
                allElementsNeedingDetails.push(...elementsNeedingDetails);

                const workState = currentArtistPagination[sec.key];
                if (workState && (workState.next || (workState.localPending && workState.localPending.length > 0))) {
                    const moreWrap = document.createElement('div');
                    moreWrap.className = 'artist-load-more-wrap';
                    moreWrap.id = 'artist-more-wrap-' + sec.key;

                    const moreBtn = document.createElement('button');
                    moreBtn.type = 'button';
                    moreBtn.className = 'artist-load-more-btn';
                    moreBtn.id = 'artist-more-btn-' + sec.key;
                    moreBtn.dataset.workType = sec.key;
                    moreBtn.textContent = '点击加载更多';

                    moreWrap.appendChild(moreBtn);
                    fragment.appendChild(moreWrap);
                }
            }
        });

        bodyEl.appendChild(fragment);

        if (allElementsNeedingDetails && allElementsNeedingDetails.length > 0) {
            allElementsNeedingDetails.forEach(el => detailsObserver.observe(el));
        }
    } catch (error) {
        artistDetailView.innerHTML = getArtistTopBarHTML() +
            '\x3cdiv style="color: var(--red-color); text-align: center; padding: 40px;">获取个人收藏失败，请检查 Token 或网络\x3c/div>';
    }
}

async function showArtistDetailPage(artistId, artistName, source, originalCoverUrl) {
    artistForwardStack = [];
    if (artistNavStack.length >= 10) artistNavStack.shift();
    if (artistDetailView.style.display !== 'none') {
        artistNavStack.push({
            view: 'artist',
            scrollY: window.scrollY,
            html: artistDetailView.innerHTML,
            pagination: currentArtistPagination
        });
    } else {
        artistNavStack.push({
            view: 'search',
            scrollY: window.scrollY
        });
        searchView.style.display = 'none';
        artistDetailView.style.display = 'block';
    }

    window.scrollTo({ top: 0, behavior: 'instant' });

    artistDetailView.innerHTML =
        getArtistTopBarHTML() +
        '\x3cdiv style="color: var(--text-secondary); text-align: center; padding: 40px;">正在加载 ( ' + (artistName || '') + ' ) 的作品与相关艺人\x3cspan class="loading-dots">\x3c/span>\x3c/div>';

    try {
            const metaLang = api.getMetaLang();
            const langQuery = metaLang ? ('?lang=' + encodeURIComponent(metaLang)) : '';
            const response = await fetch('/api/artist/' + source + '/' + artistId + langQuery);
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const data = await response.json();

            if (data.related_artists && data.related_artists.length > 0) {
            let related = data.related_artists.filter(a => String(a.id) !== String(artistId));
            
            related.forEach(a => {
                if (a.coverUrl && !a.coverUrl.includes('Features') && !a.coverUrl.includes('AMCArtistImages')) {
                    a.coverUrl = '';
                }
            });

            if (related.length > 0 && related.length < 48) {
                const randomArtists = [...related].filter(a => a.coverUrl).sort(() => 0.5 - Math.random()).slice(0, 7);
                const fetchPromises = randomArtists.map(a => 
                    fetch('/api/artist/' + source + '/' + a.id + langQuery).then(r => r.ok ? r.json() : {}).catch(() => ({}))
                );
                const extraData = await Promise.all(fetchPromises);
                for (const d of extraData) {
                    if (d.related_artists) {
                        for (const ra of d.related_artists) {
                            if (String(ra.id) !== String(artistId) && !related.find(existing => String(existing.id) === String(ra.id))) {
                                if (ra.coverUrl && !ra.coverUrl.includes('Features') && !ra.coverUrl.includes('AMCArtistImages')) {
                                    ra.coverUrl = '';
                                }
                                related.push(ra);
                            }
                        }
                    }
                }
            }
            data.related_artists = related.slice(0, 48);
        }

        currentArtistPagination = {
            artistId: artistId,
            source: source,
            latest_release: { next: data.latest_release_next_offset || null, isLoading: false, localPending: [] },
            featured_albums: { next: data.featured_albums_next_offset || null, isLoading: false, localPending: [] },
            albums: { next: data.albums_next_offset || null, isLoading: false, localPending: [] },
            live_albums: { next: data.live_albums_next_offset || null, isLoading: false, localPending: [] },
            compilation_albums: { next: data.compilation_albums_next_offset || null, isLoading: false, localPending: [] },
            singles: { next: data.singles_next_offset || null, isLoading: false, localPending: [] },
            appears_on_albums: { next: data.appears_on_albums_next_offset || null, isLoading: false, localPending: [] },
            playlists: { next: data.playlists_next_offset || null, isLoading: false, localPending: [] },
            videos: { next: data.videos_next_offset || null, isLoading: false },
            related_artists: { next: data.related_artists_next_offset || null, isLoading: false, localPending: [] },
            stations: { next: data.stations_next_offset || null, isLoading: false, localPending: [] }
        };

        const placeholderImg = "/assets/ipod.jpg";
        let imageUrl = data.image || placeholderImg;

        if (originalCoverUrl !== undefined && (!originalCoverUrl || originalCoverUrl.includes('ipod.jpg'))) {
            imageUrl = placeholderImg;
        }

        artistDetailView.innerHTML =
            getArtistTopBarHTML() +
            '\x3cdiv class="artist-modal-header">' +
                '\x3cimg src="' + imageUrl + '" onerror="this.onerror=null;this.src=\'' + placeholderImg + '\';">' +
                '\x3cdiv class="artist-modal-info">' +
                    '\x3ch1>' + (data.artist || artistName || '') + '\x3c/h1>' +
                    '\x3cp>' + (data.description || '') + '\x3c/p>' +
                '\x3c/div>' +
            '\x3c/div>' +
            '\x3cdiv class="artist-modal-body">\x3c/div>';

        const bodyEl = artistDetailView.querySelector('.artist-modal-body');
        const sections = [
            { key: 'latest_release', title: '最新发行' },
            { key: 'featured_albums', title: '代表专辑' },
            { key: 'albums', title: '专辑' },
            { key: 'singles', title: 'EP & 单曲' },
            { key: 'videos', title: 'MV 视频' },
            { key: 'playlists', title: '艺人歌单' },
            { key: 'live_albums', title: '现场Live' },
            { key: 'compilation_albums', title: '合集' },
            { key: 'appears_on_albums', title: '参与作品' },
            { key: 'stations', title: '艺人电台' },
            { key: 'related_artists', title: '相关艺人' }
        ];

        const allElementsNeedingDetails = [];
        const fragment = document.createDocumentFragment();

        sections.forEach(sec => {
            let items = data[sec.key] || [];
            if (sec.key === 'stations' && (!items || items.length === 0)) {
                items = data.stations || [];
            }
            if (items.length > 0) {
                if (sec.key === 'albums' || sec.key === 'singles' || sec.key === 'videos') {
                    items.sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
                }

                if (items.length > 24 && currentArtistPagination[sec.key] && currentArtistPagination[sec.key].localPending !== undefined) {
                    currentArtistPagination[sec.key].localPending = items.slice(24);
                    items = items.slice(0, 24);
                }

                state.storeItems(items);
                const h2 = document.createElement('h2');
                h2.textContent = sec.title;
                fragment.appendChild(h2);

                const grid = document.createElement('div');
                grid.className = 'artist-modal-grid';
                grid.id = 'artist-modal-grid-' + sec.key;
                fragment.appendChild(grid);

                const elementsNeedingDetails = ui.renderCoverWall(items, grid, true);
                allElementsNeedingDetails.push(...elementsNeedingDetails);

                const workState = currentArtistPagination[sec.key];
                if (workState && (workState.next || (workState.localPending && workState.localPending.length > 0))) {
                    const moreWrap = document.createElement('div');
                    moreWrap.className = 'artist-load-more-wrap';
                    moreWrap.id = 'artist-more-wrap-' + sec.key;

                    const moreBtn = document.createElement('button');
                    moreBtn.type = 'button';
                    moreBtn.className = 'artist-load-more-btn';
                    moreBtn.id = 'artist-more-btn-' + sec.key;
                    moreBtn.dataset.workType = sec.key;
                    moreBtn.textContent = '点击加载更多';

                    moreWrap.appendChild(moreBtn);
                    fragment.appendChild(moreWrap);
                }
            }
        });
        
        bodyEl.appendChild(fragment);

        if (allElementsNeedingDetails && allElementsNeedingDetails.length > 0) {
            allElementsNeedingDetails.forEach(el => detailsObserver.observe(el));
        }
    } catch (error) {
        artistDetailView.innerHTML =
            getArtistTopBarHTML() +
            '\x3cdiv style="color: var(--red-color); text-align: center; padding: 40px;">加载艺人详情失败...\x3c/div>';
    }
}

async function loadMoreArtistPageWorks(typeKey, isSimilar = false) {
    if (!currentArtistPagination) return;
    const workState = currentArtistPagination[typeKey];
    if (!workState || (!workState.next && (!workState.localPending || workState.localPending.length === 0)) || workState.isLoading) return;

    workState.isLoading = true;
    const moreBtn = document.getElementById('artist-more-btn-' + typeKey);
    const moreWrap = document.getElementById('artist-more-wrap-' + typeKey);
    if (moreBtn) {
        moreBtn.disabled = true;
        moreBtn.textContent = '正在加载...';
    }

    try {
        if (!workState.localPending) {
            workState.localPending = [];
        }

        if (workState.localPending.length < 24 && workState.next) {
            const metaLang = api.getMetaLang();
            const langParam = metaLang ? ('&lang=' + encodeURIComponent(metaLang)) : '';
            if (isSimilar && typeKey === 'albums') {
                const response = await fetch(`/api/similar_albums/${currentArtistPagination.source}/${currentArtistPagination.artistId}?offset=${workState.next}${langParam}`);
                if (!response.ok) throw new Error('HTTP ' + response.status);
                const data = await response.json();
                const newItems = data.items || [];
                workState.next = data.next_offset || null;
                workState.localPending = workState.localPending.concat(newItems);
            } else {
                const response = await fetch('/api/artist/' + currentArtistPagination.source + '/' + currentArtistPagination.artistId + '?work_type=' + typeKey + '&offset=' + workState.next + langParam);
                if (!response.ok) throw new Error('HTTP ' + response.status);
                const data = await response.json();
                const newItems = data[typeKey] || [];
                workState.next = data[typeKey + '_next_offset'] || null;
                workState.localPending = workState.localPending.concat(newItems);
            }
        }

        let itemsToRender = [];
        if (workState.localPending.length > 0) {
            itemsToRender = workState.localPending.slice(0, 24);
            workState.localPending = workState.localPending.slice(24);
        }

        if (itemsToRender.length > 0) {
            state.storeItems(itemsToRender);
            const grid = document.getElementById('artist-modal-grid-' + typeKey);
            if (grid) {
                const elementsNeedingDetails = ui.renderCoverWall(itemsToRender, grid, true);
                if (elementsNeedingDetails && elementsNeedingDetails.length > 0) {
                    elementsNeedingDetails.forEach(el => detailsObserver.observe(el));
                }
            }
        }
    } catch (e) {
        if (!workState.localPending || workState.localPending.length === 0) {
            workState.next = null;
        }
    } finally {
        workState.isLoading = false;
        if (!workState.next && (!workState.localPending || workState.localPending.length === 0)) {
            if (moreBtn) {
                moreBtn.disabled = false;
                moreBtn.textContent = '点击收起';
                moreBtn.dataset.action = 'collapse';
            }
        } else if (moreBtn) {
            moreBtn.disabled = false;
            moreBtn.textContent = '点击加载更多';
            moreBtn.dataset.action = 'load_more';
        }
    }
}

function goBackFromArtistDetail() {
    if (artistNavStack.length === 0) return;
    const prevState = artistNavStack.pop();
    if (prevState && prevState.view === 'artist') {
        if (artistForwardStack.length >= 10) artistForwardStack.shift();
        artistForwardStack.push({
            view: 'artist',
            scrollY: window.scrollY,
            html: artistDetailView.innerHTML,
            pagination: currentArtistPagination
        });
        currentArtistPagination = prevState.pagination;
        artistDetailView.innerHTML = prevState.html;
        updateArtistNavButtons();
        requestAnimationFrame(() => {
            window.scrollTo({ top: prevState.scrollY, behavior: 'instant' });
        });
    } else {
        artistForwardStack = [];
        currentArtistPagination = null;
        artistDetailView.style.display = 'none';
        artistDetailView.innerHTML = '';
        searchView.style.display = 'block';
        requestAnimationFrame(() => {
            window.scrollTo({ top: prevState ? prevState.scrollY : 0, behavior: 'instant' });
        });
    }
}

function goForwardInArtistDetail() {
    if (artistForwardStack.length === 0) return;
    const nextState = artistForwardStack.pop();
    if (artistNavStack.length >= 10) artistNavStack.shift();
    artistNavStack.push({
        view: 'artist',
        scrollY: window.scrollY,
        html: artistDetailView.innerHTML,
        pagination: currentArtistPagination
    });
    currentArtistPagination = nextState.pagination;
    artistDetailView.innerHTML = nextState.html;
    updateArtistNavButtons();
    requestAnimationFrame(() => {
        window.scrollTo({ top: nextState.scrollY, behavior: 'instant' });
    });
}

function goHomeFromArtistDetail() {
    artistNavStack = [];
    artistForwardStack = [];
    currentArtistPagination = null;
    artistDetailView.style.display = 'none';
    artistDetailView.innerHTML = '';
    searchView.style.display = 'block';

    const logo = document.getElementById('logo');
    if (logo) {
        logo.click();
    }
    window.scrollTo({ top: 0, behavior: 'instant' });
}

function handleCardClick(event) {
    const backBtnTarget = event.target.closest('.artist-back-btn');
    if (backBtnTarget) {
        event.preventDefault();
        event.stopPropagation();
        if (!backBtnTarget.disabled) goBackFromArtistDetail();
        return;
    }

    const homeBtnTarget = event.target.closest('.artist-home-btn');
    if (homeBtnTarget) {
        event.preventDefault();
        event.stopPropagation();
        goHomeFromArtistDetail();
        return;
    }

    const forwardBtnTarget = event.target.closest('.artist-forward-btn');
    if (forwardBtnTarget) {
        event.preventDefault();
        event.stopPropagation();
        if (!forwardBtnTarget.disabled) goForwardInArtistDetail();
        return;
    }

    const moreWorkBtnTarget = event.target.closest('.artist-load-more-btn');
    if (moreWorkBtnTarget) {
        event.preventDefault();
        event.stopPropagation();
        const workType = moreWorkBtnTarget.dataset.workType;
        const action = moreWorkBtnTarget.dataset.action || 'load_more';
        const isSimilar = moreWorkBtnTarget.dataset.isSimilar === 'true';
        if (workType && !moreWorkBtnTarget.disabled) {
            if (action === 'collapse') {
                const grid = document.getElementById('artist-modal-grid-' + workType);
                if (grid) {
                    const items = Array.from(grid.children);
                    for (let i = 24; i < items.length; i++) {
                        items[i].style.display = 'none';
                    }
                }
                moreWorkBtnTarget.textContent = '点击加载更多';
                moreWorkBtnTarget.dataset.action = 'expand';
                const gridEl = document.getElementById('artist-modal-grid-' + workType);
                if(gridEl && gridEl.previousElementSibling) {
                    gridEl.previousElementSibling.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            } else if (action === 'expand') {
                const grid = document.getElementById('artist-modal-grid-' + workType);
                if (grid) {
                    const items = Array.from(grid.children);
                    items.forEach(item => item.style.display = '');
                }
                const workState = currentArtistPagination[workType];
                if (!workState.next && (!workState.localPending || workState.localPending.length === 0)) {
                    moreWorkBtnTarget.textContent = '点击收起';
                    moreWorkBtnTarget.dataset.action = 'collapse';
                } else {
                    moreWorkBtnTarget.textContent = '点击加载更多';
                    moreWorkBtnTarget.dataset.action = 'load_more';
                }
            } else {
                loadMoreArtistPageWorks(workType, isSimilar);
            }
        }
        return;
    }

    const coverItem = event.target.closest('.cover-item');
    if (!coverItem) return;

    const item = state.allItemsStore.get(coverItem.dataset.stableId);
    if (!item) {
         return;
    }

    const artistLinkTarget = event.target.closest('a.artist-link');
    if (artistLinkTarget) {
        event.preventDefault();
        event.stopPropagation();
        const artistId = artistLinkTarget.dataset.artistId;
        const artistName = artistLinkTarget.dataset.artistName;
        const artistSource = artistLinkTarget.dataset.artistSource;
        if (artistId && artistName && artistSource) {
            showArtistDetailPage(artistId, artistName, artistSource);
        } else if (artistName) {
            api.getAlbumDetails(item, true).then(fullItem => {
                const foundArtist = (fullItem.artists || []).find(a => a.name.toLowerCase() === artistName.toLowerCase() && a.id);
                if (foundArtist) {
                    showArtistDetailPage(foundArtist.id, foundArtist.name, foundArtist.source);
                } else {
                    alert('未查到该艺人的详情');
                }
            }).catch(err => {
                alert('查询艺人失败');
            });
        }
        return;
    }
    
    const buttonTarget = event.target.closest('a, button');
    if (buttonTarget) {
        if (buttonTarget.tagName === 'A' && buttonTarget.target === '_blank') return;
        event.preventDefault();
        event.stopPropagation();

        if (buttonTarget.classList.contains('copy-link-btn')) {
            navigator.clipboard.writeText(item.rawUrl).then(() => {
                buttonTarget.innerHTML = state.ICONS.check;
                setTimeout(() => { buttonTarget.innerHTML = state.ICONS.copy; }, 1500);
            });
        } else if (buttonTarget.classList.contains('main-download-btn')) {
            if (item.type === 'video') {
                api.startAlbumBrowserDownload(item, buttonTarget, 'hires');
                return;
            }
            if (item.type === 'playlist' || item.type === 'station') {
                api.startAlbumBrowserDownload(item, buttonTarget, 'hires');
                return;
            }
            const showQualityMenu = async () => {
                if (!item.audioTraits || item.audioTraits.length === 0) {
                    try {
                        const richData = await api.getAlbumDetails(item, true);
                        if (richData && !richData.error) {
                            Object.assign(item, richData);
                            state.allItemsStore.set(coverItem.dataset.stableId, item);
                            coverItem.innerHTML = ui.createCoverItemHTML(item);
                        }
                    } catch (e) {
                            console.warn(e);
                    }
                }
                
                const traits = item.audioTraits || [];
                const isHiRes = traits.includes('hi-res-lossless') || item.isHiRes || item.isHires;
                const isLossless = traits.includes('lossless') || isHiRes;
                const isAtmos = traits.includes('atmos') || item.isAtmos;
                
                if (!isLossless && !isHiRes && !isAtmos && item.type !== 'video' && item.type !== 'music-video' && item.type !== 'playlist' && item.type !== 'station') {
                    alert('该专辑仅提供 AAC ，垃圾音质拒绝下载');
                    return;
                }

                const downloadView = coverItem.querySelector('.download-view');
                const initialView = coverItem.querySelector('.initial-view');
                if (downloadView && initialView) {
                    initialView.style.display = 'none';
                    downloadView.style.display = 'flex';
                } else {
                    const defaultQuality = item.type === 'playlist' ? 'hires' : 'lossless';
                    api.startAlbumBrowserDownload(item, buttonTarget, defaultQuality);
                }
            };
            showQualityMenu();
        } else if (buttonTarget.classList.contains('download-view-item')) {
            const quality = buttonTarget.dataset.quality || 'hires';
            const downloadView = coverItem.querySelector('.download-view');
            const initialView = coverItem.querySelector('.initial-view');
            if (downloadView && initialView) {
                downloadView.style.display = 'none';
                initialView.style.display = 'flex';
            }
            api.startAlbumBrowserDownload(item, buttonTarget, quality);
        } else if (buttonTarget.classList.contains('download-view-back-btn')) {
            const downloadView = coverItem.querySelector('.download-view');
            const initialView = coverItem.querySelector('.initial-view');
            if (downloadView && initialView) {
                downloadView.style.display = 'none';
                initialView.style.display = 'flex';
            }
        } else if (buttonTarget.classList.contains('tracklist-btn')) {
            window.__currentTrackModalItem = item;
            if (item.type === 'video') modals.showVideoModal(item);
            else modals.showTrackModal(item);
        } else if (buttonTarget.classList.contains('similar-btn')) {
            showSimilarAlbumsPage(item);
        }
        return;
    }

    if (!event.target.closest('a, button')) {
        event.preventDefault();
        if (event.detail === 1) {
            window.__cardClickTimer = setTimeout(() => {
                if (item.type === 'artist') {
                    showArtistDetailPage(item.id, item.name, item.source || `apple_${api.getCurrentRegion()}`, item.coverUrl);
                }
            }, 250);
        } else if (event.detail === 2) {
            clearTimeout(window.__cardClickTimer);
        }
    }
}

function setupEventListeners() {
    const customTooltip = document.createElement('div');
    customTooltip.style.cssText = 'position:fixed; background:var(--card-bg, #333); color:var(--text-primary, #fff); padding:6px 10px; border-radius:6px; font-size:12px; line-height:1.5; z-index:10000; pointer-events:none; display:none; white-space:pre-line; max-width:340px; text-align:left; box-shadow:0 4px 10px rgba(0,0,0,0.3); border:1px solid var(--border-color, #444);';
    document.body.appendChild(customTooltip);

    const attachImmediateTooltip = (selector, textOrFn) => {
        const el = document.querySelector(selector);
        if (!el) return;
        el.addEventListener('mouseenter', () => {
            customTooltip.textContent = typeof textOrFn === 'function' ? textOrFn() : textOrFn;
            customTooltip.style.display = 'block';
            const rect = el.getBoundingClientRect();
            let top = rect.bottom + 8;
            if (top + customTooltip.offsetHeight > window.innerHeight - 10) {
                top = Math.max(10, rect.top - customTooltip.offsetHeight - 8);
            }
            const left = Math.max(10, Math.min(window.innerWidth - customTooltip.offsetWidth - 10, rect.left + rect.width / 2 - customTooltip.offsetWidth / 2));
            customTooltip.style.top = top + 'px';
            customTooltip.style.left = left + 'px';
        });
        el.addEventListener('mouseleave', () => {
            customTooltip.style.display = 'none';
        });
    };
    attachImmediateTooltip('.github-link', '打开 Github');
    attachImmediateTooltip('#settings-btn', '设置');
    attachImmediateTooltip('#meta_lang_help', getCurrentRegionLangTooltip);

    const logo = document.getElementById('logo');
    if (logo) {
        logo.removeAttribute('onclick');
        logo.onclick = null;
        logo.addEventListener('click', (e) => {
            e.preventDefault();
            searchInput.value = '';
            searchResultsContainer.style.display = 'none';
            filterContainer.style.display = 'none';
            homepageTabContainer.style.display = 'flex';

            const regionControlWrap = document.getElementById('regionControlWrap');
            const dropdownEl = document.getElementById('moduleDropdown');
            if (regionControlWrap && dropdownEl && regionControlWrap.parentElement !== homepageTabContainer) {
                dropdownEl.insertAdjacentElement('afterend', regionControlWrap);
            }

            const activeTab = homepageTabContainer.querySelector('.homepage-tab.active') || homepageTabContainer.querySelector('.homepage-tab');
            if (activeTab) {
                activeTab.click();
            }
        });
    }

    let settingsSnapshot = {};

    const loadSettingsToUI = () => {
        const ls = (key, defaultVal) => localStorage.getItem(key) ?? defaultVal;
        const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
        inputs.forEach(input => {
            const val = ls(input.id, null);
            if (val !== null) {
                if (input.type === 'checkbox') {
                    input.checked = val === 'true';
                } else {
                    input.value = val;
                }
            }
        });
    };

    const folderInput = document.getElementById('set_folder_format');
    const trackInput = document.getElementById('set_track_format');
    if (folderInput && trackInput) {
        const smallHint = folderInput.closest('div').querySelector('small');
        window.updateFormatHighlights = () => {
            if (!smallHint) return;
            const folderVal = folderInput.value;
            const trackVal = trackInput.value;
            
            const folderParams = ['{artist}', '{album}', '{year}', '{codec}', '{explicit}', '{trackCount}'];
            const trackParams = ['{artist}', '{album}', '{disc}', '{track}', '{title}', '{year}', '{upc}', '{isrc}', '{codec}', '{explicit}', '{trackCount}'];
            
            let html = '文件夹可用参数: ';
            html += folderParams.map(p => folderVal.includes(p) ? `<span style="color: var(--yellow-color);">${p}</span>` : p).join(' ');
            html += '<br>曲目名可用参数: ';
            html += trackParams.map(p => trackVal.includes(p) ? `<span style="color: var(--yellow-color);">${p}</span>` : p).join(' ');
            
            smallHint.innerHTML = html;
        };
        folderInput.addEventListener('input', window.updateFormatHighlights);
        trackInput.addEventListener('input', window.updateFormatHighlights);
    }

    const settingsBtn = document.getElementById('settings-btn');
    if (settingsBtn) {
        settingsBtn.addEventListener('click', () => {
            loadSettingsToUI();
            updateMetaLangPlaceholder();
            if (typeof window.updateFormatHighlights === 'function') window.updateFormatHighlights();
            const statusEl = document.getElementById('compat_regions_status');
            if (statusEl) {
                const compatRegs = getStoredCompatRegions();
                statusEl.style.color = 'var(--yellow-color)';
                statusEl.textContent = compatRegs.length > 0 ? `已本地同步 ${compatRegs.length} 个兼容区域` : '';
            }
            settingsSnapshot = {};
            const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
            inputs.forEach(input => {
                settingsSnapshot[input.id] = input.type === 'checkbox' ? input.checked : input.value;
            });
            document.getElementById('settings-modal').style.display = 'flex';
            resizeAllAutoFitInputs();
        });
    }

    const fetchCompatBtn = document.getElementById('btn_fetch_compat_regions');
    if (fetchCompatBtn) {
        fetchCompatBtn.addEventListener('click', async () => {
            const keyInput = document.getElementById('set_compat_api_key');
            const statusEl = document.getElementById('compat_regions_status');
            const apiKey = (keyInput?.value || '').trim();
            if (!apiKey) {
                if (statusEl) {
                    statusEl.style.color = 'var(--red-color)';
                    statusEl.textContent = '请先输入 API Key';
                }
                return;
            }
            fetchCompatBtn.disabled = true;
            fetchCompatBtn.textContent = '拉取中...';
            if (statusEl) {
                statusEl.style.color = 'var(--text-secondary)';
                statusEl.textContent = '正在拉取可用区域...';
            }
            try {
                const resp = await fetch('/api/compat_status', {
                    headers: { 'X-Compat-Key': apiKey }
                });
                const data = await resp.json();
                if (!resp.ok || data.code !== 0 || !Array.isArray(data.regions) || data.regions.length === 0) {
                    throw new Error(data.msg || `HTTP ${resp.status}`);
                }
                const regs = Array.from(new Set(data.regions.map(s => String(s).trim().toLowerCase()).filter(Boolean)));
                localStorage.setItem('set_compat_api_key', apiKey);
                localStorage.setItem('set_compat_regions', JSON.stringify(regs));
                settingsSnapshot['set_compat_api_key'] = apiKey;
                window.AmDecrypt?.clearKeyCache?.();
                if (window.__renderRegionMenu) {
                    window.__renderRegionMenu(serverDefaultRegions, regs, 'compat');
                }
                triggerRegionChange();
                if (statusEl) {
                    statusEl.style.color = 'var(--yellow-color)';
                    statusEl.textContent = `已同步 ${regs.length} 个区域（仅保存在本地）`;
                }
            } catch (err) {
                if (statusEl) {
                    statusEl.style.color = 'var(--red-color)';
                    statusEl.textContent = `拉取失败: ${err.message || err}`;
                }
            } finally {
                fetchCompatBtn.disabled = false;
                fetchCompatBtn.textContent = '拉取';
            }
        });
    }

    document.querySelectorAll('.settings-tab').forEach(tab => {
        tab.addEventListener('click', (e) => {
            document.querySelectorAll('.settings-tab').forEach(t => {
                t.classList.remove('active');
                t.style.fontWeight = 'normal';
                t.style.color = 'var(--text-color)';
            });
            e.target.classList.add('active');
            e.target.style.fontWeight = 'bold';
            e.target.style.color = 'var(--yellow-color)';
            
            document.querySelectorAll('.settings-pane').forEach(pane => {
                pane.style.display = 'none';
            });
            document.getElementById(e.target.dataset.target).style.display = 'block';
        });
    });

    document.getElementById('btn_save_settings')?.addEventListener('click', (e) => {
        const prevCompatKey = (localStorage.getItem('set_compat_api_key') || '').trim();
        const prevMetaLang = (localStorage.getItem('set_meta_lang') || '').trim();
        const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
        settingsSnapshot = {};
        inputs.forEach(input => {
            if (input.type === 'checkbox') {
                localStorage.setItem(input.id, input.checked);
            } else {
                localStorage.setItem(input.id, input.value);
            }
            settingsSnapshot[input.id] = input.type === 'checkbox' ? input.checked : input.value;
        });
        const nextCompatKey = (localStorage.getItem('set_compat_api_key') || '').trim();
        const nextMetaLang = (localStorage.getItem('set_meta_lang') || '').trim();
        let needRefresh = false;
        if (!nextCompatKey) {
            localStorage.removeItem('set_compat_regions');
            const statusEl = document.getElementById('compat_regions_status');
            if (statusEl) statusEl.textContent = '';
            window.AmDecrypt?.clearKeyCache?.();
            if (window.__renderRegionMenu) {
                window.__renderRegionMenu(serverDefaultRegions, [], 'local');
            }
            needRefresh = true;
        } else if (nextCompatKey !== prevCompatKey) {
            window.AmDecrypt?.clearKeyCache?.();
        }
        if (nextMetaLang !== prevMetaLang) {
            state.allItemsStore.clear();
            needRefresh = true;
        }
        if (needRefresh) {
            triggerRegionChange();
        }
        document.getElementById('allRegionDecryptToggle')?.dispatchEvent(new Event('change'));
        const btn = e.target;
        btn.textContent = '✓';
        setTimeout(() => { btn.textContent = '保存'; }, 1500);
    });

    document.getElementById('btn_reset_settings')?.addEventListener('click', (e) => {
        localStorage.clear();
        document.getElementById('meta_title').checked = true;
        document.getElementById('meta_artist').checked = true;
        document.getElementById('meta_albumArtist').checked = true;
        document.getElementById('meta_album').checked = true;
        document.getElementById('meta_composer').checked = true;
        document.getElementById('meta_year').checked = true;
        document.getElementById('meta_track').checked = true;
        document.getElementById('meta_disc').checked = true;
        document.getElementById('meta_genre').checked = true;
        document.getElementById('meta_copyright').checked = true;
        document.getElementById('meta_upc').checked = true;
        document.getElementById('meta_isrc').checked = true;
        document.getElementById('meta_label').checked = true;
        document.getElementById('meta_audioLocale').checked = true;
        document.getElementById('meta_codec').checked = true;
        document.getElementById('meta_explicit').checked = true;
        document.getElementById('meta_lyrics').checked = true;
        document.getElementById('meta_cover').checked = true;
        if (document.getElementById('set_dl_meta_json')) document.getElementById('set_dl_meta_json').checked = true;
        document.getElementById('set_dl_pdf').checked = true;
        const metaLangInput = document.getElementById('set_meta_lang');
        if (metaLangInput) metaLangInput.value = '';
        state.allItemsStore.clear();
        document.getElementById('allRegionDecryptToggle').checked = true;
        document.getElementById('downloadThreadCount').value = '6';
        document.getElementById('set_folder_format').value = '{artist}/{album} ({explicit})';
        document.getElementById('set_track_format').value = '{track}.({explicit}) {title}';
        if (document.getElementById('set_convert_flac')) document.getElementById('set_convert_flac').checked = false;
        document.getElementById('set_dl_album_mv').checked = true;
        document.getElementById('set_mv_res').value = '2160';
        document.getElementById('set_mv_audio').value = 'atmos';
        document.getElementById('set_dl_cover').checked = true;
        document.getElementById('set_cover_res').value = '2000';
        document.getElementById('set_lyric_trans').checked = true;
        document.getElementById('set_lyric_lang').value = 'cn';
        document.getElementById('set_lyric_api').value = '';
        document.getElementById('set_save_local').checked = false;
        document.getElementById('set_save_lyrics').value = 'ttml, lrc';
        document.getElementById('set_embed_lyrics_switch').checked = true;
        document.getElementById('set_embed_lyrics').value = 'ttml';
        document.getElementById('set_m3u8_segments').value = '8';
        const compatInput = document.getElementById('set_compat_api_key');
        if (compatInput) compatInput.value = '';
        const statusEl = document.getElementById('compat_regions_status');
        if (statusEl) statusEl.textContent = '';
        window.AmDecrypt?.clearKeyCache?.();
        if (window.__renderRegionMenu) {
            window.__renderRegionMenu(serverDefaultRegions, [], 'local');
        }
        triggerRegionChange();
        
        if (typeof window.updateFormatHighlights === 'function') window.updateFormatHighlights();
        updateMetaLangPlaceholder();
        resizeAllAutoFitInputs();

        settingsSnapshot = {};
        const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
        inputs.forEach(input => {
            settingsSnapshot[input.id] = input.type === 'checkbox' ? input.checked : input.value;
        });
        document.getElementById('allRegionDecryptToggle')?.dispatchEvent(new Event('change'));
        
        const btn = e.target;
        btn.textContent = '✓';
        setTimeout(() => { btn.textContent = '默认'; }, 1500);
    });

    const clearSearchBtn = document.getElementById('clearSearchButton');
    if (clearSearchBtn && searchInput) {
        searchInput.addEventListener('input', () => {
            clearSearchBtn.style.display = searchInput.value.length > 0 ? 'flex' : 'none';
        });
        clearSearchBtn.addEventListener('click', () => {
            searchInput.value = '';
            clearSearchBtn.style.display = 'none';
            searchInput.focus();
        });
    }

    const searchBtn = document.getElementById('searchButton');
    if (searchBtn) {
        searchBtn.innerHTML = '\x3csvg viewBox="0 0 24 24">\x3cpath d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z">\x3c/path>\x3c/svg>';
        searchBtn.addEventListener('click', doSearch);
    }
    searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    
    const dlBtn = document.getElementById('directDownloadButton');
    if (dlBtn) {
        dlBtn.style.display = 'flex';
        dlBtn.innerHTML = '\x3csvg viewBox="0 0 24 24">\x3cpath d="M19 9h-4V3H9v6H5l7 7 7-7zM5 18v2h14v-2H5z"/>\x3c/svg>';
        dlBtn.addEventListener('click', () => {
            const url = searchInput.value.trim();
            if (!url.startsWith('http')) { alert('请输入有效的URL。'); return; }
            const item = { rawUrl: url, name: '直接链接', id: 'direct_' + Date.now() };
            api.startAlbumBrowserDownload(item, dlBtn, 'hires');
        });
    }

    document.body.addEventListener('dblclick', async (e) => {
        const coverItem = e.target.closest('.cover-item');
        if (!coverItem) return;
        const item = state.allItemsStore.get(coverItem.dataset.stableId);
        if (item && item.type === 'album') {
            const updatedItem = await api.checkQobuzPdf(item);
            state.allItemsStore.set(coverItem.dataset.stableId, updatedItem);
            coverItem.innerHTML = ui.createCoverItemHTML(updatedItem);
        }
    });

    document.body.addEventListener('mousedown', e => {
        if (e.button === 1 && e.target.closest('.cover-item')) {
            e.preventDefault();
        }
    });

    document.addEventListener('mouseover', (e) => {
        const coverItem = e.target.closest('.cover-item');
        if (coverItem && !coverItem.hasAttribute('data-hover-timer') && !coverItem.classList.contains('is-dragging') && !coverItem.classList.contains('is-returning') && !coverItem.classList.contains('drag-leaving')) {
            coverItem.classList.remove('hover-leaving');
            coverItem.setAttribute('data-hover-timer', 'true');
            coverItem._scrollTimer = setTimeout(() => {
                const overlay = coverItem.querySelector('.overlay-info');
                if (overlay) overlay.classList.add('no-scroll-chain');
            }, 1000);
        }

        const artistLink = e.target.closest('.artist-link');
        if (artistLink && artistLink.dataset.artistId) {
            const currentCoverBox = artistLink.closest('.cover-box');
            if (!currentCoverBox) return;

            let hoverAvatarEl = currentCoverBox.querySelector('.artist-hover-avatar');
            if (!hoverAvatarEl) {
                hoverAvatarEl = document.createElement('img');
                hoverAvatarEl.className = 'artist-hover-avatar';
                hoverAvatarEl.style.display = 'none';
                currentCoverBox.appendChild(hoverAvatarEl);
            }
            
            const cacheKey = artistLink.dataset.artistSource + '-' + artistLink.dataset.artistId;
            hoverAvatarEl.dataset.currentId = cacheKey;
            
            const showAvatar = (src) => {
                if (hoverAvatarEl.dataset.currentId === cacheKey) {
                    hoverAvatarEl.src = src;
                    hoverAvatarEl.style.display = 'block';
                }
            };

            if (!window.__avatarCache) window.__avatarCache = {};
            
            if (window.__avatarCache[cacheKey]) {
                if (window.__avatarCache[cacheKey] !== 'none' && window.__avatarCache[cacheKey] !== 'loading') {
                    showAvatar(window.__avatarCache[cacheKey]);
                }
            } else {
                window.__avatarCache[cacheKey] = 'loading';
                fetch('/api/artist/' + artistLink.dataset.artistSource + '/' + artistLink.dataset.artistId)
                    .then(r => r.ok ? r.json() : {})
                    .then(d => {
                        if (d.image && !d.image.includes('ipod.jpg')) {
                            const img = new Image();
                            img.onload = () => {
                                window.__avatarCache[cacheKey] = d.image;
                                showAvatar(d.image);
                            };
                            img.src = d.image;
                        } else {
                            window.__avatarCache[cacheKey] = 'none';
                        }
                    }).catch(() => {
                        window.__avatarCache[cacheKey] = 'none';
                    });
            }
        }
    }, true);

    document.addEventListener('mouseout', (e) => {
        const coverItem = e.target.closest('.cover-item');
        if (coverItem && !coverItem.contains(e.relatedTarget)) {
            clearTimeout(coverItem._scrollTimer);
            coverItem.removeAttribute('data-hover-timer');
            const overlay = coverItem.querySelector('.overlay-info');
            if (overlay) overlay.classList.remove('no-scroll-chain');
            if (!coverItem.classList.contains('is-dragging') && !coverItem.classList.contains('is-returning') && !coverItem.classList.contains('drag-leaving')) {
                coverItem.classList.remove('hover-leaving');
                void coverItem.offsetWidth;
                coverItem.classList.add('hover-leaving');
            }
        }

        const artistLink = e.target.closest('.artist-link');
        if (artistLink) {
            const currentCoverBox = artistLink.closest('.cover-box');
            if (currentCoverBox) {
                const hoverAvatarEl = currentCoverBox.querySelector('.artist-hover-avatar');
                if (hoverAvatarEl) {
                    hoverAvatarEl.style.display = 'none';
                    hoverAvatarEl.dataset.currentId = '';
                }
            }
        }
    }, true);

    const svgNS = 'http://www.w3.org/2000/svg';
    const dragLineSvg = document.createElementNS(svgNS, 'svg');
    dragLineSvg.setAttribute('class', 'card-drag-line-svg');
    const dragLineDefs = document.createElementNS(svgNS, 'defs');
    const dragLineGrad = document.createElementNS(svgNS, 'linearGradient');
    dragLineGrad.setAttribute('id', 'cardDragLineGrad');
    dragLineGrad.setAttribute('gradientUnits', 'userSpaceOnUse');
    const stop1 = document.createElementNS(svgNS, 'stop');
    stop1.setAttribute('offset', '0%');
    stop1.setAttribute('stop-color', '#ffca28');
    stop1.setAttribute('stop-opacity', '0.35');
    const stop2 = document.createElementNS(svgNS, 'stop');
    stop2.setAttribute('offset', '55%');
    stop2.setAttribute('stop-color', '#ffca28');
    stop2.setAttribute('stop-opacity', '0.85');
    const stop3 = document.createElementNS(svgNS, 'stop');
    stop3.setAttribute('offset', '100%');
    stop3.setAttribute('stop-color', '#ffca28');
    stop3.setAttribute('stop-opacity', '1');
    dragLineGrad.appendChild(stop1);
    dragLineGrad.appendChild(stop2);
    dragLineGrad.appendChild(stop3);
    dragLineDefs.appendChild(dragLineGrad);
    dragLineSvg.appendChild(dragLineDefs);

    const dragLinePath = document.createElementNS(svgNS, 'path');
    dragLinePath.setAttribute('class', 'card-drag-line');
    const dragOriginHalo = document.createElementNS(svgNS, 'circle');
    dragOriginHalo.setAttribute('class', 'card-drag-origin-halo');
    dragOriginHalo.setAttribute('r', '7');
    const dragOriginDot = document.createElementNS(svgNS, 'circle');
    dragOriginDot.setAttribute('class', 'card-drag-origin-dot');
    dragOriginDot.setAttribute('r', '3.5');
    const dragEndDot = document.createElementNS(svgNS, 'circle');
    dragEndDot.setAttribute('class', 'card-drag-end-dot');
    dragEndDot.setAttribute('r', '3');
    dragLineSvg.appendChild(dragOriginHalo);
    dragLineSvg.appendChild(dragLinePath);
    dragLineSvg.appendChild(dragOriginDot);
    dragLineSvg.appendChild(dragEndDot);
    document.body.appendChild(dragLineSvg);

    const setDragLineDisplay = (val) => {
        dragLinePath.style.display = val;
        dragOriginHalo.style.display = val;
        dragOriginDot.style.display = val;
        dragEndDot.style.display = val;
    };
    setDragLineDisplay('none');

    const ROPE_SEGMENTS = 16;
    const ROPE_STEP_MS = 8;
    let ropeNodes = [];
    let dragLineRaf = null;
    let dragLineLastTime = 0;
    let ropeAccumulator = 0;
    let dragLineActiveEl = null;
    let dragLineOriginXDoc = 0;
    let dragLineOriginYDoc = 0;
    let dragLineVisible = false;

    const hideDragLine = () => {
        if (dragLineRaf) {
            cancelAnimationFrame(dragLineRaf);
            dragLineRaf = null;
        }
        dragLineActiveEl = null;
        dragLineVisible = false;
        dragLineLastTime = 0;
        ropeAccumulator = 0;
        ropeNodes = [];
        setDragLineDisplay('none');
    };

    const getCardAnchor = (el, originXDoc, originYDoc, customRect) => {
        const coverBox = el.querySelector('.cover-box') || el;
        const rect = customRect || coverBox.getBoundingClientRect();
        const ox = originXDoc - window.scrollX;
        const oy = originYDoc - window.scrollY;
        const r = el.dataset.itemType === 'artist'
            ? Math.min(rect.width, rect.height) / 2
            : Math.min(9, rect.width / 2, rect.height / 2);
        const ix = Math.max(rect.left + r, Math.min(ox, rect.right - r));
        const iy = Math.max(rect.top + r, Math.min(oy, rect.bottom - r));
        const vx = ox - ix;
        const vy = oy - iy;
        const dist = Math.hypot(vx, vy);
        if (dist <= r + 0.5) return null;
        const tx = ix + (vx / dist) * r;
        const ty = iy + (vy / dist) * r;
        return {
            ox,
            oy,
            tx,
            ty,
            txDoc: tx + window.scrollX,
            tyDoc: ty + window.scrollY,
            dist: Math.hypot(tx - ox, ty - oy)
        };
    };

    const initRopeNodes = (oxDoc, oyDoc, txDoc, tyDoc) => {
        ropeNodes = [];
        for (let i = 0; i <= ROPE_SEGMENTS; i++) {
            const t = i / ROPE_SEGMENTS;
            const x = oxDoc + (txDoc - oxDoc) * t;
            const y = oyDoc + (tyDoc - oyDoc) * t;
            ropeNodes.push({
                x,
                y,
                prevX: x,
                prevY: y,
                vx: 0,
                vy: 0
            });
        }
    };

    const stepRopePhysics = (oxDoc, oyDoc, txDoc, tyDoc, dist, isReturning) => {
        if (ropeNodes.length !== ROPE_SEGMENTS + 1) {
            initRopeNodes(oxDoc, oyDoc, txDoc, tyDoc);
            return;
        }
        ropeNodes[0].prevX = ropeNodes[0].x;
        ropeNodes[0].prevY = ropeNodes[0].y;
        ropeNodes[0].x = oxDoc;
        ropeNodes[0].y = oyDoc;
        ropeNodes[0].vx = 0;
        ropeNodes[0].vy = 0;
        ropeNodes[ROPE_SEGMENTS].prevX = ropeNodes[ROPE_SEGMENTS].x;
        ropeNodes[ROPE_SEGMENTS].prevY = ropeNodes[ROPE_SEGMENTS].y;
        ropeNodes[ROPE_SEGMENTS].x = txDoc;
        ropeNodes[ROPE_SEGMENTS].y = tyDoc;
        ropeNodes[ROPE_SEGMENTS].vx = 0;
        ropeNodes[ROPE_SEGMENTS].vy = 0;

        const horizRatio = Math.abs(txDoc - oxDoc) / Math.max(1, dist);
        const angleFactor = Math.pow(horizRatio, 0.75);
        const baseSag = Math.min(220, (dist * dist) / (dist + 600) * 0.3) * angleFactor;
        const sag = isReturning ? baseSag * 0.32 : baseSag;
        const sagTerm = (4 * sag) / (ROPE_SEGMENTS * ROPE_SEGMENTS);
        const k = isReturning ? 0.55 : 0.46;
        const kRest = isReturning ? 0.08 : 0.022;
        const damp = isReturning ? 0.8 : 0.875;

        const nextX = new Array(ROPE_SEGMENTS + 1);
        const nextY = new Array(ROPE_SEGMENTS + 1);
        for (let i = 1; i < ROPE_SEGMENTS; i++) {
            const t = i / ROPE_SEGMENTS;
            const restX = oxDoc + (txDoc - oxDoc) * t;
            const restY = oyDoc + (tyDoc - oyDoc) * t + sag * 4 * t * (1 - t);
            const node = ropeNodes[i];
            const fx = ((ropeNodes[i - 1].x + ropeNodes[i + 1].x) * 0.5 - node.x) * k + (restX - node.x) * kRest;
            const fy = ((ropeNodes[i - 1].y + ropeNodes[i + 1].y) * 0.5 + sagTerm - node.y) * k + (restY - node.y) * kRest;
            node.vx = (node.vx + fx) * damp;
            node.vy = (node.vy + fy) * damp;
            nextX[i] = node.x + node.vx;
            nextY[i] = node.y + node.vy;
        }
        for (let i = 1; i < ROPE_SEGMENTS; i++) {
            ropeNodes[i].prevX = ropeNodes[i].x;
            ropeNodes[i].prevY = ropeNodes[i].y;
            ropeNodes[i].x = nextX[i];
            ropeNodes[i].y = nextY[i];
        }
    };

    const renderRopePath = (anchor, alpha) => {
        const sx = window.scrollX;
        const sy = window.scrollY;
        const pts = new Array(ROPE_SEGMENTS + 1);
        pts[0] = { x: anchor.ox, y: anchor.oy };
        pts[ROPE_SEGMENTS] = { x: anchor.tx, y: anchor.ty };
        for (let i = 1; i < ROPE_SEGMENTS; i++) {
            const node = ropeNodes[i];
            pts[i] = {
                x: node.prevX + (node.x - node.prevX) * alpha - sx,
                y: node.prevY + (node.y - node.prevY) * alpha - sy
            };
        }

        let d = `M ${pts[0].x.toFixed(2)} ${pts[0].y.toFixed(2)}`;
        for (let i = 0; i < ROPE_SEGMENTS; i++) {
            const p0 = i > 0 ? pts[i - 1] : { x: 2 * pts[0].x - pts[1].x, y: 2 * pts[0].y - pts[1].y };
            const p1 = pts[i];
            const p2 = pts[i + 1];
            const p3 = i + 2 <= ROPE_SEGMENTS ? pts[i + 2] : { x: 2 * pts[ROPE_SEGMENTS].x - pts[ROPE_SEGMENTS - 1].x, y: 2 * pts[ROPE_SEGMENTS].y - pts[ROPE_SEGMENTS - 1].y };
            const cp1x = p1.x + (p2.x - p0.x) / 6;
            const cp1y = p1.y + (p2.y - p0.y) / 6;
            const cp2x = p2.x - (p3.x - p1.x) / 6;
            const cp2y = p2.y - (p3.y - p1.y) / 6;
            d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)} ${cp2x.toFixed(2)} ${cp2y.toFixed(2)} ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
        }

        dragLineGrad.setAttribute('x1', anchor.ox);
        dragLineGrad.setAttribute('y1', anchor.oy);
        dragLineGrad.setAttribute('x2', anchor.tx);
        dragLineGrad.setAttribute('y2', anchor.ty);
        dragLinePath.style.strokeWidth = Math.max(1.5, 2.35 - anchor.dist * 0.0008).toFixed(2);
        dragLinePath.setAttribute('d', d);
        dragOriginHalo.setAttribute('cx', anchor.ox);
        dragOriginHalo.setAttribute('cy', anchor.oy);
        dragOriginDot.setAttribute('cx', anchor.ox);
        dragOriginDot.setAttribute('cy', anchor.oy);
        dragEndDot.setAttribute('cx', anchor.tx);
        dragEndDot.setAttribute('cy', anchor.ty);
        setDragLineDisplay('');
    };

    let dragState = null;
    let suppressCardClick = false;

    const dragLineLoop = (now) => {
        dragLineRaf = null;
        let anchor = null;
        let isReturning = false;
        let oxDoc = 0;
        let oyDoc = 0;

        if (dragState && dragState.active) {
            oxDoc = dragState.originXDoc;
            oyDoc = dragState.originYDoc;
            const left = dragState.baseLeftDoc - window.scrollX + dragState.dx;
            const top = dragState.baseTopDoc - window.scrollY + dragState.dy;
            anchor = getCardAnchor(dragState.el, oxDoc, oyDoc, {
                left,
                top,
                right: left + dragState.boxWidth,
                bottom: top + dragState.boxHeight,
                width: dragState.boxWidth,
                height: dragState.boxHeight
            });
        } else if (dragLineActiveEl && dragLineActiveEl.classList.contains('is-returning')) {
            isReturning = true;
            oxDoc = dragLineOriginXDoc;
            oyDoc = dragLineOriginYDoc;
            anchor = getCardAnchor(dragLineActiveEl, oxDoc, oyDoc);
            if (!anchor) {
                hideDragLine();
                return;
            }
        } else {
            hideDragLine();
            return;
        }

        const dt = dragLineLastTime ? Math.min(50, now - dragLineLastTime) : 16.67;
        dragLineLastTime = now;

        if (!anchor) {
            dragLineVisible = false;
            ropeNodes = [];
            ropeAccumulator = 0;
            setDragLineDisplay('none');
        } else {
            if (!dragLineVisible) {
                initRopeNodes(oxDoc, oyDoc, anchor.txDoc, anchor.tyDoc);
                dragLineVisible = true;
                ropeAccumulator = 0;
            }
            ropeAccumulator += dt;
            while (ropeAccumulator >= ROPE_STEP_MS) {
                stepRopePhysics(oxDoc, oyDoc, anchor.txDoc, anchor.tyDoc, anchor.dist, isReturning);
                ropeAccumulator -= ROPE_STEP_MS;
            }
            renderRopePath(anchor, ropeAccumulator / ROPE_STEP_MS);
        }

        dragLineRaf = requestAnimationFrame(dragLineLoop);
    };

    document.addEventListener('animationend', (e) => {
        if ((e.animationName === 'hover-shake-leave' || e.animationName === 'drag-return-leave') && e.target.classList.contains('cover-item')) {
            e.target.classList.remove('hover-leaving', 'drag-leaving', 'is-returning');
            e.target.style.removeProperty('--drag-x');
            e.target.style.removeProperty('--drag-y');
            if (dragLineActiveEl === e.target) {
                hideDragLine();
            }
        }
    });

    document.addEventListener('dragstart', (e) => {
        if (e.target.closest && e.target.closest('.cover-item')) {
            e.preventDefault();
        }
    });

    document.addEventListener('click', (e) => {
        if (suppressCardClick) {
            suppressCardClick = false;
            e.preventDefault();
            e.stopPropagation();
        }
    }, true);

    document.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const coverItem = e.target.closest('.cover-item');
        if (!coverItem || coverItem.classList.contains('is-returning')) return;
        dragState = {
            el: coverItem,
            startX: e.pageX,
            startY: e.pageY,
            baseTopDoc: 0,
            baseLeftDoc: 0,
            boxWidth: 0,
            boxHeight: 0,
            originXDoc: 0,
            originYDoc: 0,
            dx: 0,
            dy: 0,
            active: false
        };
    });

    document.addEventListener('mousemove', (e) => {
        if (!dragState) return;
        let dx = e.pageX - dragState.startX;
        let dy = e.pageY - dragState.startY;
        if (!dragState.active) {
            if (Math.hypot(dx, dy) < 5) return;
            hideDragLine();
            dragState.active = true;
            const el = dragState.el;
            clearTimeout(el._scrollTimer);
            el.removeAttribute('data-hover-timer');
            const overlay = el.querySelector('.overlay-info');
            if (overlay) overlay.classList.remove('no-scroll-chain');
            const hoverAvatarEl = el.querySelector('.artist-hover-avatar');
            if (hoverAvatarEl) {
                hoverAvatarEl.style.display = 'none';
                hoverAvatarEl.dataset.currentId = '';
            }
            window.getSelection()?.removeAllRanges();
            el.classList.remove('hover-leaving', 'drag-leaving', 'is-returning');
            el.classList.add('is-dragging');
            el.style.transform = 'translate3d(0px, 0px, 0) rotate(0deg) scale(1.15) translateY(-5px)';
            const coverBox = el.querySelector('.cover-box') || el;
            const baseRect = coverBox.getBoundingClientRect();
            dragState.baseTopDoc = baseRect.top + window.scrollY;
            dragState.baseLeftDoc = baseRect.left + window.scrollX;
            dragState.boxWidth = baseRect.width;
            dragState.boxHeight = baseRect.height;
            dragState.originXDoc = dragState.baseLeftDoc + baseRect.width / 2;
            dragState.originYDoc = dragState.baseTopDoc + baseRect.height / 2 + 5.75;
            dragLineActiveEl = el;
            dragLineOriginXDoc = dragState.originXDoc;
            dragLineOriginYDoc = dragState.originYDoc;
            document.body.classList.add('card-dragging');
        }
        let topLimit = 0;
        document.querySelectorAll('.sticky-header, .artist-detail-top-bar').forEach(bar => {
            const rect = bar.getBoundingClientRect();
            if (rect.height > 0 && rect.bottom > topLimit) {
                topLimit = rect.bottom;
            }
        });
        const minDy = Math.min(0, topLimit - (dragState.baseTopDoc - window.scrollY));
        dy = Math.max(dy, minDy);
        const minDx = Math.min(0, -(dragState.baseLeftDoc - window.scrollX));
        const maxDx = Math.max(0, document.documentElement.clientWidth - (dragState.baseLeftDoc - window.scrollX + dragState.boxWidth));
        dx = Math.min(Math.max(dx, minDx), maxDx);
        dragState.dx = dx;
        dragState.dy = dy;
        dragState.el.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotate(0deg) scale(1.15) translateY(-5px)`;
        if (!dragLineRaf) {
            dragLineRaf = requestAnimationFrame(dragLineLoop);
        }
    });

    const endCardDrag = () => {
        if (!dragState) return;
        const stateSnapshot = dragState;
        dragState = null;
        if (!stateSnapshot.active) return;

        suppressCardClick = true;
        setTimeout(() => { suppressCardClick = false; }, 0);
        document.body.classList.remove('card-dragging');

        const el = stateSnapshot.el;
        el.style.transform = '';
        el.classList.remove('is-dragging', 'hover-leaving', 'drag-leaving', 'is-returning');

        if (Math.hypot(stateSnapshot.dx, stateSnapshot.dy) < 5) {
            hideDragLine();
            el.classList.add('drag-leaving');
            return;
        }

        el.style.setProperty('--drag-x', `${stateSnapshot.dx}px`);
        el.style.setProperty('--drag-y', `${stateSnapshot.dy}px`);
        el.classList.add('is-returning');

        dragLineActiveEl = el;
        dragLineOriginXDoc = stateSnapshot.originXDoc;
        dragLineOriginYDoc = stateSnapshot.originYDoc;
        if (!dragLineRaf) {
            dragLineRaf = requestAnimationFrame(dragLineLoop);
        }
    };

    window.addEventListener('mouseup', endCardDrag);
    window.addEventListener('blur', endCardDrag);

    document.body.addEventListener('click', (e) => {
        const listenBtn = e.target.closest('.track-listen-btn');
        if (listenBtn && listenBtn.closest('#track-modal')) {
            const trackItem = listenBtn.closest('.track-item');
            if (trackItem && window.__currentTrackModalItem && window.__currentTrackModalItem.tracks) {
                const allTracks = Array.from(document.querySelectorAll('#track-modal .track-item'));
                const index = allTracks.indexOf(trackItem);
                const track = window.__currentTrackModalItem.tracks[index];
                if (track && (track.type === 'video' || track.type === 'music-video')) {
                    e.preventDefault();
                    e.stopPropagation();
                    const mvItem = Object.assign({}, track, {
                        artist: track.artist || window.__currentTrackModalItem.artist,
                        coverUrl: track.coverUrl || window.__currentTrackModalItem.coverUrl,
                        source: window.__currentTrackModalItem.source || 'apple_cn',
                        previewVideoUrl: track.previewVideoUrl || track.previewUrl || track.m3u8Url || track.masterUrl,
                        name: track.title || track.name || window.__currentTrackModalItem.name
                    });
                    modals.showVideoModal(mvItem);
                    return;
                }
            }
        }
    }, true);

    document.body.addEventListener('click', (e) => {
        if (e.target.closest('#mainContainer') || e.target.closest('#artist-detail-modal')) {
            handleCardClick(e);
        }
        const modal = e.target.closest('.modal-overlay-container');
        if (modal) {
            if (e.target === modal || e.target.closest('.close-button')) {
                modals.closeModal(modal.id);
            }
        }
        
        const moduleDropdown = document.getElementById('moduleDropdown');
        if (moduleDropdown && !moduleDropdown.contains(e.target)) {
            moduleDropdown.classList.remove('open');
        }
    });

    const moduleDropdown = document.getElementById('moduleDropdown');
    const moduleTrigger = moduleDropdown ? moduleDropdown.querySelector('.module-dropdown-trigger') : null;
    if (moduleDropdown && moduleTrigger) {
        moduleTrigger.addEventListener('click', (e) => {
            if (e.isTrusted) {
                moduleDropdown.classList.toggle('open');
            }
        });
        const moduleMenu = moduleDropdown.querySelector('.module-dropdown-menu');
        moduleMenu.addEventListener('click', (e) => {
            const row = e.target.closest('.module-option-row');
            if (!row) return;
            e.stopPropagation();
            moduleTrigger.textContent = row.textContent;
            moduleTrigger.dataset.target = row.dataset.target;
            moduleDropdown.classList.remove('open');
            moduleTrigger.click();
        });
    }

    homepageTabContainer.addEventListener('click', (e) => {
        const tab = e.target.closest('.homepage-tab');
        if (!tab) return;

        if (tab.id === 'collectionTab') {
            let mut = localStorage.getItem('set_media_user_token');
            if (!mut) {
                alert('请到设置里填写 Media-User-Token\nMedia-User-Token 仅保存在您的浏览器本地\n服务器不会保存用户 Media-User-Token');
            } else {
                showCollectionPage(mut);
            }
            return;
        }

        homepageTabContainer.querySelectorAll('.homepage-tab').forEach(t => t.classList.remove('active'));
        tab.classList.add('active');

        searchResultsContainer.style.display = 'none';

        const targetId = tab.dataset.target;
        document.querySelectorAll('.module-section').forEach(sec => {
            sec.style.display = (sec.id === targetId) ? 'block' : 'none';
        });

        const moduleKey = targetId.replace('-section', '');
        const wallElement = document.getElementById(`${moduleKey}-wall`);
        if (wallElement && wallElement.children.length === 0) {
            wallElement.innerHTML = `\x3cp style="color: var(--text-secondary); text-align: center; grid-column: 1 / -1; margin-top: 20px;">正在加载主页内容\x3cspan class="loading-dots">\x3c/span>\x3c/p>`;
            loadModulePage(moduleKey, 1);
        }
    });

    const appleSubFilters = document.getElementById('appleSubFilters');
    if (appleSubFilters) appleSubFilters.remove();

    const ALL_REGIONS_LIST = [['cn', 'CN 🇨🇳'], ['us', 'US 🇺🇸'], ['hk', 'HK 🇭🇰'], ['tw', 'TW 🇹🇼'], ['jp', 'JP 🇯🇵'], ['kr', 'KR 🇰🇷'], ['gb', 'GB 🇬🇧'], ['de', 'DE 🇩🇪'], ['fr', 'FR 🇫🇷'], ['it', 'IT 🇮🇹'], ['es', 'ES 🇪🇸'], ['pt', 'PT 🇵🇹'], ['nl', 'NL 🇳🇱'], ['be', 'BE 🇧🇪'], ['ch', 'CH 🇨🇭'], ['at', 'AT 🇦🇹'], ['se', 'SE 🇸🇪'], ['no', 'NO 🇳🇴'], ['dk', 'DK 🇩🇰'], ['fi', 'FI 🇫🇮'], ['ie', 'IE 🇮🇪'], ['pl', 'PL 🇵🇱'], ['cz', 'CZ 🇨🇿'], ['ca', 'CA 🇨🇦'], ['au', 'AU 🇦🇺'], ['nz', 'NZ 🇳🇿'], ['in', 'IN 🇮🇳'], ['br', 'BR 🇧🇷'], ['mx', 'MX 🇲🇽'], ['ar', 'AR 🇦🇷'], ['cl', 'CL 🇨🇱'], ['co', 'CO 🇨🇴'], ['sg', 'SG 🇸🇬'], ['my', 'MY 🇲🇾'], ['th', 'TH 🇹🇭'], ['ph', 'PH 🇵🇭'], ['id', 'ID 🇮🇩'], ['vn', 'VN 🇻🇳'], ['ae', 'AE 🇦🇪'], ['sa', 'SA 🇸🇦'], ['tr', 'TR 🇹🇷'], ['il', 'IL 🇮🇱'], ['za', 'ZA 🇿🇦']];

    let regionControlWrap = document.getElementById('regionControlWrap');
    let regionSelect = document.getElementById('regionSelect');
    if (!regionControlWrap) {
        regionControlWrap = document.createElement('div');
        regionControlWrap.id = 'regionControlWrap';
        regionControlWrap.className = 'region-control-wrap';

        regionSelect = document.createElement('div');
        regionSelect.id = 'regionSelect';
        regionSelect.className = 'region-select custom-region-dropdown';
        regionSelect.dataset.value = 'cn';
        regionSelect.value = 'cn';

        const triggerBtn = document.createElement('div');
        triggerBtn.className = 'region-dropdown-trigger';
        triggerBtn.textContent = 'CN 🇨🇳';
        const menuList = document.createElement('div');
        menuList.className = 'region-dropdown-menu';
        regionSelect.appendChild(triggerBtn);
        regionSelect.appendChild(menuList);
        regionControlWrap.style.flexBasis = 'auto';
        regionControlWrap.style.justifyContent = 'center';
        regionControlWrap.style.marginTop = '0px';
        regionControlWrap.appendChild(regionSelect);

        const dropdownEl = document.getElementById('moduleDropdown');
        if (dropdownEl) {
            dropdownEl.insertAdjacentElement('afterend', regionControlWrap);
        } else {
            homepageTabContainer.appendChild(regionControlWrap);
        }
        
        const toggleInput = document.getElementById('allRegionDecryptToggle');
        if (toggleInput) {
            toggleInput.addEventListener('change', () => {
                api.setAllRegionDecrypt(toggleInput.checked);
                if (menuList) {
                    menuList.querySelectorAll('.region-decrypt-chk').forEach(chk => {
                        const row = chk.closest('.region-option-row');
                        const isRowValid = row && row.classList.contains('valid');
                        chk.disabled = !isRowValid || !toggleInput.checked;
                    });
                }
            });
        }

        const threadInput = document.getElementById('downloadThreadCount');
        if (threadInput) {
            threadInput.addEventListener('input', function() {
                let val = parseInt(this.value, 10);
                if (val > 10) { this.value = 10; } 
                else if (val < 1 && this.value !== '') { this.value = 1; }
            });
            threadInput.addEventListener('blur', function() {
                if (this.value === '') { this.value = 3; }
            });
        }

        triggerBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            regionSelect.classList.toggle('open');
        });

        document.addEventListener('click', (e) => {
            if (!regionSelect.contains(e.target)) {
                regionSelect.classList.remove('open');
            }
        });
    }

    const triggerRegionChange = () => {
        updateMetaLangPlaceholder();
        Object.keys(state.moduleStates).forEach(k => delete state.moduleStates[k]);
        document.querySelectorAll('.module-section .cover-wall').forEach(w => { w.innerHTML = ''; });
        if (searchResultsContainer.style.display !== 'none') {
            doSearch();
        } else {
            const latestTab = homepageTabContainer.querySelector('.homepage-tab[data-target="latest-section"]');
            if (latestTab) {
                latestTab.click();
            } else {
                loadModulePage('latest', 1);
            }
        }
    };

    window.__renderRegionMenu = (localRegions, compatRegions = [], preferMode = null) => {
        const menuList = regionSelect.querySelector('.region-dropdown-menu');
        const triggerBtn = regionSelect.querySelector('.region-dropdown-trigger');
        const allDecryptLabel = document.getElementById('allDecryptSwitchLabel');
        menuList.innerHTML = '';

        const normalizeList = (list) => Array.from(new Set(
            (Array.isArray(list) ? list : [])
                .map(s => String(s || '').trim().toLowerCase())
                .filter(Boolean)
        ));
        const orderStorefronts = (list) => {
            const ordered = [];
            ALL_REGIONS_LIST.forEach(([val]) => {
                if (list.includes(val)) ordered.push(val);
            });
            list.forEach((val) => {
                if (!ordered.includes(val)) ordered.push(val);
            });
            return ordered;
        };

        const localList = orderStorefronts(normalizeList(localRegions));
        const compatList = orderStorefronts(normalizeList(compatRegions));
        const compatSet = new Set(compatList);
        const regionLabelMap = new Map(ALL_REGIONS_LIST);

        const entries = [];
        localList.forEach((sf) => {
            const baseLabel = regionLabelMap.get(sf) || sf.toUpperCase();
            const label = compatSet.has(sf) ? ('本地_' + baseLabel) : baseLabel;
            entries.push({ sf, mode: 'local', key: 'local:' + sf, label });
        });
        compatList.forEach((sf) => {
            const baseLabel = regionLabelMap.get(sf) || sf.toUpperCase();
            entries.push({ sf, mode: 'compat', key: 'compat:' + sf, label: baseLabel });
        });

        api.setWrapperRegionsConfig(entries);

        const isMultiRegion = entries.length >= 2;
        const toggleInput = document.getElementById('allRegionDecryptToggle');
        if (allDecryptLabel) {
            allDecryptLabel.style.display = isMultiRegion ? 'block' : 'none';
        }
        if (!isMultiRegion) {
            api.setAllRegionDecrypt(false);
        } else {
            api.setAllRegionDecrypt(toggleInput ? toggleInput.checked : false);
        }

        const setTriggerDisplay = (label, count) => {
            triggerBtn.textContent = '';
            const labelSpan = document.createElement('span');
            labelSpan.className = 'region-trigger-label';
            labelSpan.textContent = label;
            const countSpan = document.createElement('span');
            countSpan.className = 'region-trigger-count';
            countSpan.textContent = String(count);
            triggerBtn.appendChild(labelSpan);
            triggerBtn.appendChild(countSpan);
        };

        const prevSf = regionSelect.dataset.value || 'cn';
        const prevKey = regionSelect.dataset.entryKey || '';
        let currentEntry = null;
        if (preferMode) {
            currentEntry = entries.find(e => e.mode === preferMode && e.sf === prevSf)
                || entries.find(e => e.mode === preferMode);
        }
        if (!currentEntry && prevKey) {
            currentEntry = entries.find(e => e.key === prevKey);
        }
        if (!currentEntry) {
            currentEntry = entries.find(e => e.sf === prevSf) || entries[0];
        }

        if (currentEntry) {
            regionSelect.dataset.value = currentEntry.sf;
            regionSelect.value = currentEntry.sf;
            regionSelect.dataset.mode = currentEntry.mode;
            regionSelect.dataset.entryKey = currentEntry.key;
            setTriggerDisplay(currentEntry.label, entries.length);
            updateMetaLangPlaceholder();
        }

        entries.forEach((entry) => {
            const row = document.createElement('div');
            row.className = 'region-option-row valid' + (currentEntry && entry.key === currentEntry.key ? ' selected' : '');
            row.dataset.val = entry.sf;
            row.dataset.mode = entry.mode;
            row.dataset.entryKey = entry.key;

            const nameSpan = document.createElement('span');
            nameSpan.className = 'region-option-label';
            nameSpan.textContent = entry.label;
            row.appendChild(nameSpan);

            if (isMultiRegion) {
                const chk = document.createElement('input');
                chk.type = 'checkbox';
                chk.className = 'region-decrypt-chk';
                chk.checked = api.checkedDecryptRegions.has(entry.key);
                chk.disabled = !api.allRegionDecryptEnabled;
                chk.title = '是否参与解密';

                chk.addEventListener('click', (e) => {
                    e.stopPropagation();
                    api.toggleDecryptRegion(entry.key, chk.checked);
                });

                row.appendChild(chk);
            }

            row.addEventListener('click', (e) => {
                e.stopPropagation();
                const prevMode = regionSelect.dataset.mode;
                regionSelect.dataset.value = entry.sf;
                regionSelect.value = entry.sf;
                regionSelect.dataset.mode = entry.mode;
                regionSelect.dataset.entryKey = entry.key;
                setTriggerDisplay(entry.label, entries.length);
                menuList.querySelectorAll('.region-option-row').forEach(r => r.classList.remove('selected'));
                row.classList.add('selected');
                regionSelect.classList.remove('open');
                if (prevMode !== entry.mode) {
                    window.AmDecrypt?.clearKeyCache?.();
                }
                triggerRegionChange();
            });

            menuList.appendChild(row);
        });
    };

    filterContainer.addEventListener('click', e => {
        const target = e.target.closest('.filter-tab');
        if (!target) return;
        
        if (target.classList.contains('source-tab')) {
            document.querySelectorAll('.filter-tabs .source-tab.active').forEach(t => t.classList.remove('active'));
            target.classList.add('active');
        } else if (target.classList.contains('type-tab')) {
            target.classList.toggle('active');
        }
        
        if (searchResultsContainer.style.display !== 'none') {
             applyFilterAndRender(true);
        }
    });
    
    document.querySelectorAll('.modal-overlay-container').forEach(modal => {
        modal.addEventListener('click', (e) => {
            if (e.target === modal || e.target.closest('.close-button')) {
                modals.closeModal(modal.id);
                if (modal.id === 'settings-modal' && Object.keys(settingsSnapshot).length > 0) {
                    const inputs = document.querySelectorAll('#settings-content input, #settings-content select');
                    inputs.forEach(input => {
                        if (settingsSnapshot.hasOwnProperty(input.id)) {
                            if (input.type === 'checkbox') {
                                input.checked = settingsSnapshot[input.id];
                            } else {
                                input.value = settingsSnapshot[input.id];
                            }
                        }
                    });
                }
            }
        });
    });

    const trackModalEl = document.getElementById('track-modal');
    if (trackModalEl) {
        let isFormattingDesc = false;
        const formatAlbumDescription = () => {
            if (isFormattingDesc) return;
            const descEl = trackModalEl.querySelector('#modal-album-description');
            if (!descEl) return;
            if (descEl.querySelector('.album-desc-text-body')) return;

            const rawText = descEl.textContent || '';
            if (!rawText.trim()) return;

            isFormattingDesc = true;
            descEl.textContent = '';

            const textBody = document.createElement('div');
            textBody.className = 'album-desc-text-body collapsed';
            textBody.textContent = rawText;
            descEl.appendChild(textBody);

            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.className = 'album-desc-toggle-btn';
            toggleBtn.textContent = '点击加载更多';
            toggleBtn.style.display = 'none';
            descEl.appendChild(toggleBtn);

            toggleBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                const isCollapsed = textBody.classList.toggle('collapsed');
                toggleBtn.textContent = isCollapsed ? '点击加载更多' : '收起';
            });

            requestAnimationFrame(() => {
                if (textBody.scrollHeight > textBody.clientHeight + 2) {
                    toggleBtn.style.display = 'inline-block';
                } else {
                    textBody.classList.remove('collapsed');
                }
                isFormattingDesc = false;
            });
        };

        if (window.__albumDescObserver) {
            window.__albumDescObserver.disconnect();
        }
        
        const descObserver = new MutationObserver(() => {
            formatAlbumDescription();
        });
        descObserver.observe(trackModalEl, { childList: true, subtree: true, characterData: true });
        
        window.__albumDescObserver = descObserver;
    }

    const statusToast = document.getElementById('statusToast');
    if (statusToast) {
        statusToast.addEventListener('click', e => {
            const toggleBtn = e.target.closest('#toggleTaskbarBtn');
            if (toggleBtn) {
                const isMin = statusToast.classList.toggle('minimized');
                toggleBtn.innerHTML = isMin ? ui.TASKBAR_ICONS.restore : ui.TASKBAR_ICONS.minimize;
                toggleBtn.title = isMin ? '恢复显示' : '最小化';
                const popup = document.getElementById('queuePopup');
                if (isMin && popup) popup.classList.remove('open');
            }
            if (e.target.id === 'cancelDownloadBtn') {
                api.cancelDownload();
            }
            if (e.target.id === 'queueBadge') {
                const popup = document.getElementById('queuePopup');
                if (popup) popup.classList.toggle('open');
            }
            const cancelQueueBtn = e.target.closest('.queue-cancel-btn');
            if (cancelQueueBtn) {
                api.removeFromQueue(cancelQueueBtn.dataset.queueId);
            }
        });
    }

    const backToTopBtn = document.getElementById('backToTopBtn');
    if(backToTopBtn) {
        backToTopBtn.addEventListener('click', () => {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        });
    }
    
    let scrollTicking = false;
    window.addEventListener('scroll', () => {
        if (scrollTicking) return;
        scrollTicking = true;
        requestAnimationFrame(() => {
            scrollTicking = false;
            const scrollY = window.scrollY || document.documentElement.scrollTop;
            if (backToTopBtn) {
                backToTopBtn.classList.toggle('show', scrollY > 300);
            }

            if (artistDetailView && artistDetailView.style.display !== 'none') {
                return;
            }

            const scrollCheckPosition = window.innerHeight + scrollY;
            const scrollHeight = document.documentElement.scrollHeight;

            if (scrollCheckPosition < scrollHeight - 600) return;

            if (searchResultsContainer.style.display !== 'none') {
                if (!isLoadingMore && displayedItemsCount < state.filteredSearchResults.length) {
                    loadMoreItems();
                } else if (!isFetchingSearch && hasMoreSearchResults && displayedItemsCount >= state.filteredSearchResults.length) {
                    fetchAndAppendSearchResults();
                }
            } else {
                const visibleSection = document.querySelector('.module-section[style*="display: block"]');
                if (visibleSection) {
                    const moduleKey = visibleSection.id.replace('-section', '');
                    const moduleState = state.moduleStates[moduleKey];
                    if (moduleState && moduleState.hasMore && !moduleState.isLoading) {
                       loadModulePage(moduleKey, moduleState.currentPage + 1);
                    }
                }
            }
        });
    }, { passive: true });

    AUTO_FIT_INPUT_IDS.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        const sync = () => resizeAutoFitInput(el);
        el.addEventListener('input', sync);
        el.addEventListener('change', sync);
        el.addEventListener('blur', sync);
    });

    window.addEventListener('resize', () => {
        const modal = document.getElementById('settings-modal');
        if (modal && modal.style.display === 'flex') {
            resizeAllAutoFitInputs();
        }
    });
}

document.addEventListener('DOMContentLoaded', async () => {
    setupEventListeners();
    loadStorefrontsData();
    try {
        const pdfRes = await fetch('/api/qobuz_pdf?q=all');
        if (pdfRes.ok) {
            const pdfData = await pdfRes.json();
            state.setPdfCache(pdfData.cache || {});
            state.setPdfProxy(pdfData.proxy !== false);
        }
    } catch (e) {}
    try {
        const r = await fetch('/api/regions');
        const data = await r.json();
        const ls = (key, defaultVal) => localStorage.getItem(key) ?? defaultVal;
        
        const el1 = document.getElementById('set_save_local');
        if(el1) el1.checked = ls('set_save_local', 'false') === 'true';
        const el2 = document.getElementById('set_save_lyrics');
        if(el2) el2.value = ls('set_save_lyrics', 'ttml, lrc');
        const el3 = document.getElementById('set_embed_lyrics_switch');
        if(el3) el3.checked = ls('set_embed_lyrics_switch', 'true') === 'true';
        const el4 = document.getElementById('set_embed_lyrics');
        if(el4) el4.value = ls('set_embed_lyrics', 'ttml');
        
        document.getElementById('meta_title').checked = ls('meta_title', 'true') === 'true';
        document.getElementById('meta_artist').checked = ls('meta_artist', 'true') === 'true';
        document.getElementById('meta_albumArtist').checked = ls('meta_albumArtist', 'true') === 'true';
        document.getElementById('meta_album').checked = ls('meta_album', 'true') === 'true';
        document.getElementById('meta_composer').checked = ls('meta_composer', 'true') === 'true';
        document.getElementById('meta_year').checked = ls('meta_year', 'true') === 'true';
        document.getElementById('meta_track').checked = ls('meta_track', 'true') === 'true';
        document.getElementById('meta_disc').checked = ls('meta_disc', 'true') === 'true';
        document.getElementById('meta_genre').checked = ls('meta_genre', 'true') === 'true';
        document.getElementById('meta_copyright').checked = ls('meta_copyright', 'true') === 'true';
        document.getElementById('meta_upc').checked = ls('meta_upc', 'true') === 'true';
        document.getElementById('meta_isrc').checked = ls('meta_isrc', 'true') === 'true';
        document.getElementById('meta_label').checked = ls('meta_label', 'true') === 'true';
        document.getElementById('meta_audioLocale').checked = ls('meta_audioLocale', 'true') === 'true';
        document.getElementById('meta_codec').checked = ls('meta_codec', 'true') === 'true';
        document.getElementById('meta_explicit').checked = ls('meta_explicit', 'true') === 'true';
        document.getElementById('meta_lyrics').checked = ls('meta_lyrics', 'true') === 'true';
        document.getElementById('meta_cover').checked = ls('meta_cover', 'true') === 'true';
        if (document.getElementById('set_dl_meta_json')) {
            document.getElementById('set_dl_meta_json').checked = ls('set_dl_meta_json', 'true') === 'true';
        }
        
        document.getElementById('set_dl_pdf').checked = ls('set_dl_pdf', 'true') === 'true';
        document.getElementById('allRegionDecryptToggle').checked = ls('allRegionDecryptToggle', 'false') === 'true';
        document.getElementById('downloadThreadCount').value = ls('downloadThreadCount', '6');

        document.getElementById('set_folder_format').value = ls('set_folder_format', '{artist}/{album} ({explicit})');
        document.getElementById('set_track_format').value = ls('set_track_format', '{track}.({explicit}) {title}');
        const elConvertFlac = document.getElementById('set_convert_flac');
        if (elConvertFlac) elConvertFlac.checked = ls('set_convert_flac', 'false') === 'true';
        document.getElementById('set_dl_album_mv').checked = ls('set_dl_album_mv', 'true') === 'true';
        document.getElementById('set_mv_res').value = ls('set_mv_res', '2160');
        document.getElementById('set_mv_audio').value = ls('set_mv_audio', 'atmos');
        document.getElementById('set_dl_cover').checked = ls('set_dl_cover', 'true') === 'true';
        document.getElementById('set_cover_res').value = ls('set_cover_res', '2000');
        document.getElementById('set_lyric_trans').checked = ls('set_lyric_trans', 'true') === 'true';
        document.getElementById('set_lyric_lang').value = ls('set_lyric_lang', 'cn');
        const elLyricApi = document.getElementById('set_lyric_api');
        if (elLyricApi) elLyricApi.value = ls('set_lyric_api', '');
        document.getElementById('set_m3u8_segments').value = ls('set_m3u8_segments', '6');
        const elMetaLang = document.getElementById('set_meta_lang');
        if (elMetaLang) elMetaLang.value = ls('set_meta_lang', '');
        const elCompatKey = document.getElementById('set_compat_api_key');
        if (elCompatKey) elCompatKey.value = ls('set_compat_api_key', '');
        resizeAllAutoFitInputs();
        
        const regs = (Array.isArray(data.regions) && data.regions.length > 0)
            ? data.regions.map(s => s.toLowerCase())
            : ['us'];
        serverDefaultRegions = regs;
        const compatRegs = getStoredCompatRegions();
        if (window.__renderRegionMenu) {
            window.__renderRegionMenu(serverDefaultRegions, compatRegs, compatRegs.length > 0 ? 'compat' : 'local');
        }
    } catch (e) {
        serverDefaultRegions = ['us'];
        const compatRegs = getStoredCompatRegions();
        if (window.__renderRegionMenu) {
            window.__renderRegionMenu(serverDefaultRegions, compatRegs, compatRegs.length > 0 ? 'compat' : 'local');
        }
    }
    const firstTab = document.querySelector('.homepage-tab');
    if (firstTab) firstTab.click();

    const params = new URLSearchParams(window.location.search);
    const dlUrl = params.get('dl');
    const quality = params.get('quality') || 'hires';
    if (dlUrl && dlUrl.startsWith('http')) {
        searchInput.value = dlUrl;
        doSearch();
        const isVideo = dlUrl.includes('/music-video/');
        const item = { rawUrl: dlUrl, name: params.get('name') || '直接链接', id: 'direct_' + Date.now(), type: isVideo ? 'video' : 'album' };
        setTimeout(() => {
            api.startAlbumBrowserDownload(item, document.getElementById('directDownloadButton'), quality);
        }, 300);
    }
});