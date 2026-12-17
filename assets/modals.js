import * as api from './api.js?v=0.0.2';
import * as ui from './ui.js';
import * as state from './state.js';

export function openModal(modalId) {
    document.body.style.overflow = 'hidden';
    document.getElementById(modalId).style.display = 'flex';
}

export function closeModal(modalId) {
    const modal = document.getElementById(modalId);
    if (modal) {
        modal.style.display = 'none';
        modal.querySelectorAll('video, audio').forEach(p => p.pause());
        const content = modal.querySelector('.modal-content');
        if (content && content.onscroll) {
            content.onscroll = null;
        }
    }
    
    const anyModalOpen = Array.from(document.querySelectorAll('.modal-overlay-container')).some(m => m.style.display === 'flex');
    if (!anyModalOpen) {
        document.body.style.overflow = 'auto';
    }
}

function initializeModal(modalId) {
    let modal = document.getElementById(modalId);
    if (!modal) {
        modal = document.createElement('div');
        modal.id = modalId;
        modal.className = 'modal-overlay-container';
        modal.style.display = 'none';
        document.body.appendChild(modal);
    }
    
    if (!modal.querySelector('.modal-content')) {
        const content = document.createElement('div');
        content.className = 'modal-content';
        modal.appendChild(content);
    }
    return modal;
}

export async function showTrackModal(item) {
    const modalId = 'track-modal';
    const modal = initializeModal(modalId);
    const content = modal.querySelector('.modal-content');
    
    let artistNameForDisplay = '未知艺术家';
    if (item && typeof item.artist === 'string' && item.artist) {
        artistNameForDisplay = item.artist;
    } else if (item && typeof item.artist_name === 'string' && item.artist_name) {
        artistNameForDisplay = item.artist_name;
    } else if (item && Array.isArray(item.artists) && item.artists.length > 0) {
        artistNameForDisplay = item.artists.map(a => a.name).join(', ');
    }

    content.innerHTML = `
        <span class="close-button">&times;</span>
        <div class="modal-header">
            <div class="modal-album-details">
                <img id="modal-album-art" src="${item.coverUrl || ''}">
                <div class="modal-album-info">
                    <div id="modal-album-title" class="title">${item.name || ''}</div>
                    <div id="modal-album-artist" class="artist">${artistNameForDisplay}</div>
                </div>
            </div>
        </div>
        <div id="modal-album-description" style="display:none;"></div>
        <div id="track-list"><p style="text-align: center; padding: 20px;">正在加载曲目...</p></div>
        <div class="modal-player-container" style="display: none;">
            <audio id="modal-audio-player" controls style="flex-grow: 1; display: block;"></audio>
            <button id="closePlayerBtn" title="关闭播放器" style="display: block;">&times;</button>
        </div>`;
    
    openModal(modalId);

    try {
        let fullItem = item;
        if (!item.tracks || item.tracks.length === 0) {
            fullItem = await api.getAlbumDetails(item, true);
            state.storeItems([fullItem]);
        }
        
        const stableId = fullItem.source + '-' + fullItem.id;
        const elementOnPage = document.querySelector('div.cover-item[data-stable-id="' + stableId + '"]');
        if (elementOnPage) {
            elementOnPage.innerHTML = ui.createCoverItemHTML(fullItem);
        }

        const descriptionDiv = modal.querySelector('#modal-album-description');
        if (fullItem.description) {
            descriptionDiv.innerHTML = fullItem.description.replace(/\n/g, '<br>');
            descriptionDiv.style.display = 'block';
        }

        const albumInfoDiv = modal.querySelector('.modal-album-info');
        const existingBooklet = albumInfoDiv.querySelector('.modal-album-booklet');
        if(existingBooklet) existingBooklet.remove();
        if (fullItem.pdfBooklets && fullItem.pdfBooklets.length > 0) {
            const bookletContainer = document.createElement('div');
            bookletContainer.className = 'modal-album-booklet';
            bookletContainer.style.marginTop = '10px';
            fullItem.pdfBooklets.forEach(booklet => {
                if (booklet.url && booklet.title) {
                    const bookletLink = document.createElement('a');
                    bookletLink.href = booklet.url;
                    bookletLink.target = '_blank';
                    bookletLink.style.cssText = `display: inline-flex; align-items: center; gap: 8px; text-decoration: none; color: var(--text-secondary); margin-right: 15px; transition: color 0.2s;`;
                    bookletLink.innerHTML = `${state.ICONS.book} <span>${booklet.title}</span>`;
                    bookletLink.onmouseover = () => bookletLink.style.color = 'var(--primary-color)';
                    bookletLink.onmouseout = () => bookletLink.style.color = 'var(--text-secondary)';
                    bookletContainer.appendChild(bookletLink);
                }
            });
            albumInfoDiv.appendChild(bookletContainer);
        }

        const trackListDiv = modal.querySelector('#track-list');
        const playerContainer = modal.querySelector('.modal-player-container');
        const audioPlayer = modal.querySelector('#modal-audio-player');
        const closePlayerBtn = modal.querySelector('#closePlayerBtn');
        let currentlyPlayingBtn = null;
        let inlineWrapper = null;
        trackListDiv.innerHTML = '';
        
        const tracks = fullItem.tracks || [];
        if (tracks.length > 0) {
            tracks.forEach((track, index) => {
                const div = document.createElement('div');
                div.className = 'track-item';
                div.dataset.trackIndex = index;

                let trackListenHTML = '';
                if (track.previewUrl || track.url) { 
                    trackListenHTML = `<button class="track-listen-btn" title="试听">${state.ICONS.play}</button>`;
                }
                const trackDownloadHTML = `<button class="track-download-btn-server" title="下载此单曲" data-track-id="${track.id}" data-track-name="${track.name.replace(/"/g, '&quot;')}">${state.ICONS.download}</button>`;
                const trackNumStr = String(track.track_number || index + 1).padStart(2, '0');
                div.innerHTML = `
                    <div>${track.disk_number || 1}-${trackNumStr}. ${track.name}</div>
                    <div class="track-actions">
                        <span style="color:var(--text-secondary); font-size:0.9em; margin-right:15px;">${track.duration || ''}</span>
                        ${trackListenHTML}
                        ${trackDownloadHTML}
                    </div>`;
                
                const serverDownloadBtn = div.querySelector('.track-download-btn-server');
                if (serverDownloadBtn) {
                    serverDownloadBtn.onclick = e => {
                        e.preventDefault();
                        e.stopPropagation();
                        closeModal(modalId);
                        const cleanTrackName = track.title || track.name || fullItem.fullTitle || fullItem.name || 'Track';
                        const trackTitle = trackNumStr + '. ' + cleanTrackName;
                        
                        api.startBrowserDownload(fullItem, trackTitle, track.id || track.url, serverDownloadBtn);
                    };
                }
                
                const listenBtn = div.querySelector('.track-listen-btn');
                if (listenBtn) {
                    listenBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        
                        if (track.type === 'video' || track.type === 'music-video') {
                            const mvItem = Object.assign({}, track, {
                                artist: track.artist || window.__currentTrackModalItem?.artist,
                                coverUrl: track.coverUrl || window.__currentTrackModalItem?.coverUrl,
                                source: window.__currentTrackModalItem?.source || 'apple_cn',
                                previewVideoUrl: track.previewVideoUrl || track.previewUrl || track.m3u8Url || track.masterUrl,
                                name: track.title || track.name || window.__currentTrackModalItem?.name
                            });
                            showVideoModal(mvItem);
                            return;
                        }
                        
                        const previewUrl = track.previewUrl || track.url;
                        
                        if (currentlyPlayingBtn === listenBtn) {
                            if (audioPlayer.paused) {
                                audioPlayer.play();
                            } else {
                                audioPlayer.pause();
                            }
                        } else {
                            if (currentlyPlayingBtn) {
                                currentlyPlayingBtn.innerHTML = state.ICONS.play;
                                currentlyPlayingBtn.style.display = '';
                                currentlyPlayingBtn.closest('.track-item').classList.remove('playing');
                            }
                            
                            if (!inlineWrapper) {
                                inlineWrapper = document.createElement('div');
                                inlineWrapper.className = 'inline-player-active';
                                inlineWrapper.appendChild(playerContainer);
                            }
                            div.insertAdjacentElement('afterend', inlineWrapper);
                            playerContainer.style.display = 'flex';
                            
                            audioPlayer.src = previewUrl;
                            audioPlayer.play();
                            currentlyPlayingBtn = listenBtn;
                            currentlyPlayingBtn.style.display = 'none';
                            
                            div.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        }
                    });
                }

                trackListDiv.appendChild(div);
            });

            audioPlayer.onplay = () => {
                if (currentlyPlayingBtn) {
                    currentlyPlayingBtn.innerHTML = state.ICONS.pause;
                    currentlyPlayingBtn.closest('.track-item').classList.add('playing');
                }
            };
            audioPlayer.onpause = () => {
                if (currentlyPlayingBtn) {
                    currentlyPlayingBtn.innerHTML = state.ICONS.play;
                }
            };
            
            const cleanupPlayer = () => {
                 if (currentlyPlayingBtn) {
                    currentlyPlayingBtn.innerHTML = state.ICONS.play;
                    currentlyPlayingBtn.style.display = '';
                    currentlyPlayingBtn.closest('.track-item').classList.remove('playing');
                    currentlyPlayingBtn = null;
                }
                audioPlayer.pause();
                audioPlayer.src = '';
                playerContainer.style.display = 'none';
                if (inlineWrapper && inlineWrapper.parentNode) {
                    inlineWrapper.parentNode.removeChild(inlineWrapper);
                }
            };
            
            audioPlayer.onended = cleanupPlayer;
            closePlayerBtn.onclick = cleanupPlayer;

        } else {
            trackListDiv.innerHTML = '<p style="text-align: center; padding: 20px;">未找到曲目列表。</p>';
        }
    } catch (error) {
        const trackListDiv = modal.querySelector('#track-list');
        if(trackListDiv) trackListDiv.innerHTML = `<p style="text-align: center; padding: 20px; color: var(--red-color);">加载详细信息失败: ${error.message}</p>`;
    }
}

export async function showVideoModal(item) {
    const modalId = 'video-modal';
    const modal = initializeModal(modalId);
    const content = modal.querySelector('.modal-content');

    content.innerHTML = `
        <span class="close-button">&times;</span>
        <div id="video-info-wrapper" style="text-align: center; width:100%;">
            <div id="video-player"></div>
            <div id="video-info" style="margin-top: 15px;"><div class="title"></div><div class="artist"></div></div>
        </div>`;
    
    const videoPlayerDiv = modal.querySelector('#video-player');
    
    if (item.previewVideoUrl) {
        videoPlayerDiv.innerHTML = `<video src="${item.previewVideoUrl}" style="width: 100%; max-height: 80vh; border-radius: 8px; background-color: black;" controls autoplay></video>`;
    } else {
        videoPlayerDiv.innerHTML = `
            <img src="${item.coverUrl || ''}" style="width: 100%; max-height: 60vh; border-radius: 8px; object-fit: contain;">
            <p style="margin-top:20px; color: var(--text-secondary);">此视频没有可用的预览，请尝试在源站打开</p>
            <a href="${item.rawUrl}" target="_blank" class="video-action-button">在源站打开</a>
        `;
    }
    
    let artistNameStr = '未知艺术家';
    if (item && Array.isArray(item.artists) && item.artists.length > 0) {
        artistNameStr = item.artists.map(a => a.name).join(', ');
    }
    
    modal.querySelector('#video-info .title').textContent = item.name;
    modal.querySelector('#video-info .artist').textContent = artistNameStr;
    openModal(modalId);
}

export async function showArtistDetailModal(artistId, artistName, source) {
    if (!source) {
        return;
    }

    const modalId = 'artist-detail-modal';
    const modal = initializeModal(modalId);
    const contentWrapper = modal.querySelector('.modal-content');
    openModal(modalId);
    contentWrapper.innerHTML = '<p style="text-align:center; padding: 50px;">正在加载艺人详情...</p>';

    try {
        const response = await fetch(`/api/artist/${source}/${artistId}`);
        if (!response.ok) { 
            const err = await response.json(); 
            throw new Error(err.error || `服务器返回错误 ${response.status}`); 
        }
        const data = await response.json();
        if (data.error) { throw new Error(data.error); }
        
        state.setArtistModalPaginationState({
            artistId: artistId,
            source: source,
            albums: { next: data.albums_next_url || data.albums_next_offset, isLoading: false, work_type: 'albums' },
            singles: { next: data.singles_next_url || data.singles_next_offset, isLoading: false, work_type: source.startsWith('apple') ? 'singles' : 'epSingle' },
            videos: { next: data.videos_next_url || data.videos_next_offset, isLoading: false, work_type: 'videos' },
            related_artists: { next: data.related_artists_next_url || data.related_artists_next_offset, isLoading: false, work_type: 'related_artists' }
        });

        const allDetailItems = [...(data.albums || []), ...(data.singles || []), ...(data.videos || []), ...(data.related_artists || [])];
        state.storeItems(allDetailItems);
        
        const placeholderArtistSvg = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' fill='%23282828'/%3E%3Ctext x='50' y='55' font-family='-apple-system, sans-serif' font-size='14' fill='%23B3B3B3' text-anchor='middle'%3EArtist%3C/text%3E%3C/svg%3E";
        const imageUrl = data.image || placeholderArtistSvg;

        const headerHTML = `<div class="artist-modal-header"><img src="${imageUrl}" alt="${data.artist}"><div class="artist-modal-info"><h1>${data.artist}</h1><p>${data.description || '（无简介）'}</p></div></div>`;
        const createSectionHTML = (title, items, typeKey) => {
            if (!items || items.length === 0) return '';
            const grid = document.createElement('div');
            grid.className = 'artist-modal-grid';
            grid.id = `artist-modal-grid-${typeKey}`;
            ui.renderCoverWall(items, grid);
            
            const loadingDiv = document.createElement('div');
            loadingDiv.id = `artist-modal-loading-${typeKey}`;
            loadingDiv.className = 'artist-modal-grid-loading';
            loadingDiv.style.display = 'none';
            loadingDiv.textContent = '加载中...';
            grid.appendChild(loadingDiv);
            return `<div class="artist-modal-body-section"><h2>${title}</h2>${grid.outerHTML}</div>`;
        };

        const bodyHTML = `<div class="artist-modal-body">
            ${createSectionHTML('专辑', data.albums, 'albums')}
            ${createSectionHTML('EP & 单曲', data.singles, 'singles')}
            ${createSectionHTML('音乐视频', data.videos, 'videos')}
            ${createSectionHTML('相关艺人', data.related_artists, 'related_artists')}
        </div>`;
                  
        contentWrapper.innerHTML = `<span class="close-button">&times;</span>` + headerHTML + bodyHTML;
        contentWrapper.onscroll = handleArtistModalScroll;

        const fetchAndRefreshInParallel = async () => {
            const CONCURRENCY_LIMIT = 10; 
            const allAlbumElements = Array.from(contentWrapper.querySelectorAll('.artist-modal-grid .cover-item'));
            const tasks = allAlbumElements.filter(element => {
                if (!element.dataset.stableId) return false;
                const item = state.allItemsStore.get(element.dataset.stableId);
                return item && item.type === 'album' && !item.bitDepth;
            });

            const worker = async () => {
                while (tasks.length > 0) {
                    const element = tasks.pop();
                    if (!element) continue;
                    const item = state.allItemsStore.get(element.dataset.stableId);
                    if (!item) continue;
                    try {
                        const richData = await api.getAlbumDetails(item);
                        if (richData && !richData.error) {
                            const updatedItem = { ...item, ...richData };
                            state.allItemsStore.set(element.dataset.stableId, updatedItem);
                            element.innerHTML = ui.createCoverItemHTML(updatedItem);
                        }
                    } catch (e) {
                        console.error(e);
                    }
                }
            };

            const workerPromises = [];
            for (let i = 0; i < CONCURRENCY_LIMIT; i++) {
                workerPromises.push(worker());
            }
            await Promise.all(workerPromises);
        };
        setTimeout(fetchAndRefreshInParallel, 100);

    } catch (error) {
        contentWrapper.innerHTML = `<span class="close-button">&times;</span><p style="text-align:center; padding: 50px; color: var(--red-color);">加载艺人详情失败: ${error.message}</p>`;
    }
}

function handleArtistModalScroll(event) {
    const content = event.target;
    const scrollBuffer = 400; 

    for (const typeKey of Object.keys(state.artistModalPaginationState)) {
         if (typeKey === 'artistId' || typeKey === 'source') continue;

         const workState = state.artistModalPaginationState[typeKey];
         if (!workState || !workState.next || workState.isLoading) {
             continue;
         }
         
         const grid = document.getElementById(`artist-modal-grid-${typeKey}`);
         if (grid) {
             const gridRect = grid.getBoundingClientRect();
             const contentRect = content.getBoundingClientRect();
             if (gridRect.bottom <= contentRect.bottom + scrollBuffer) {
                 api.loadMoreArtistWorks(typeKey);
             }
         }
    }
}