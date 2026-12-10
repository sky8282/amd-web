import * as state from './state.js';

export function renderCoverWall(results, targetElement, append = false) {
    const elementsNeedingDetails = [];
    if (!append) {
        targetElement.innerHTML = '';
    }
    if (!results || results.length === 0) {
        if (!append) {
            targetElement.innerHTML = '\x3cp style="color: var(--text-secondary); text-align: center; grid-column: 1 / -1;">未找到结果...\x3c/p>';
        }
        return elementsNeedingDetails;
    }

    results.forEach(item => {
        if (!item || !item.id) return;
        const element = document.createElement('div');
        element.className = 'cover-item';
        element.dataset.itemType = item.type;
        element.dataset.stableId = item.source + '-' + item.id;
        element.style.setProperty('--rand', Math.random());
        element.innerHTML = createCoverItemHTML(item);

        if ((item.type === 'album' || item.type === 'playlist' || item.type === 'video' || item.type === 'song' || item.type === 'station') && (!item.audioTraits || item.audioTraits.length === 0 || !item.trackCount || !item.artists || item.artists.length === 0 || item.artists.some(a => !a.id))) {
            element.dataset.needsDetails = 'true';
            elementsNeedingDetails.push(element);
        }

        targetElement.appendChild(element);
    });
    return elementsNeedingDetails;
}

export function createCoverItemHTML(item) {
    const traitsArray = item.audioTraits ? (Array.isArray(item.audioTraits) ? item.audioTraits : String(item.audioTraits).split('/').map(s => s.trim())) : [];
    
    let videoCount = 0;
    if (item.tracks && Array.isArray(item.tracks)) {
        videoCount = item.tracks.filter(t => t.type === 'video' || t.type === 'music-video').length;
    }
    
    let qualityBadgeHTML = '';
    if (item.type === 'video') {
        qualityBadgeHTML = '\x3cspan class="quality-badge">V\x3c/span>';
    } else if (videoCount > 0) {
        qualityBadgeHTML = '\x3cspan class="quality-badge">V' + videoCount + '\x3c/span>';
    }

    const defaultRegion = (document.getElementById('regionSelect')?.value || 'cn').toUpperCase();
    let sourceText = defaultRegion, sourceClass = 'source-apple';
    if (item.source && item.source.startsWith('apple')) {
        const region = item.source.split('_')[1] || defaultRegion;
        sourceText = region.toUpperCase().trim();
    }

    const isAtmos = item.isAtmos || traitsArray.includes('atmos');
    if (isAtmos) {
        sourceText = 'A / ' + sourceText;
    }

    const isHiRes = item.isHires || item.isHiRes || traitsArray.includes('hi-res-lossless');
    if (isHiRes) {
        sourceText = 'H / ' + sourceText;
    }

    if (!item.hasPdf && state.pdfCache && item.id && state.pdfCache[item.id]) {
        item.hasPdf = true;
        item.pdfUrl = state.pdfCache[item.id];
        item.proxyPdf = state.pdfProxy;
    }

    if (item.hasPdf) {
        sourceText = 'P / ' + sourceText;
    }

    let hasPdfActive = item.hasPdf && item.pdfUrl;
    let copyTooltipClass = 'tooltip-right';
    let pdfTooltipClass = 'tooltip-right';
    let downloadTooltipClass = hasPdfActive ? 'tooltip-left' : 'tooltip-center';
    let tracklistTooltipClass = 'tooltip-left';

    let downloadButtonHTML = '';
    if (item.type !== 'artist') {
        downloadButtonHTML = '\x3ca class="main-download-btn ' + downloadTooltipClass + '" data-tooltip="点击下载专辑">' + state.ICONS.download + '\x3c/a>';
    }

    let pdfButtonHTML = '';
    if (hasPdfActive) {
        const pdfTarget = item.proxyPdf ? ('/api/proxy_qobuz_pdf?url=' + encodeURIComponent(item.pdfUrl)) : item.pdfUrl;
        pdfButtonHTML = '<div class="action-item"><a href="' + pdfTarget + '" target="_blank" class="pdf-download-btn ' + pdfTooltipClass + '" data-tooltip="点击下载 PDF" style="text-decoration:none;font-size:22px;font-weight:700;line-height:1;">P</a></div>';
    }

    let overlayContent = '';
    if (item.type === 'artist') {
        overlayContent = '\x3cdiv style="display:flex; flex-direction:column; justify-content:center; align-items:center; height:100%; text-align:center;">' +
            '\x3cp style="font-size:0.75em; color:var(--text-secondary); margin:0;">点击查看详情\x3c/p>\x3c/div>';
    } else {
        let artistHTML = '未知艺术家';
        if (item.type === 'playlist') {
            artistHTML = '';
        } else if (item.artists && item.artists.length > 0) {
            const normalArtists = item.artists.filter(a => !(a.source || '').includes('_label'));
            const labelArtists = item.artists.filter(a => (a.source || '').includes('_label'));

            const renderLink = (artist) => {
                const safeName = (artist.name || '').replace(/"/g, '\x26quot;');
                const artistSource = artist.source || item.source || 'apple_cn';
                let displayArtistName = artist.name || '';
                let linkClass = 'artist-link';
                if (displayArtistName.startsWith('厂牌:')) {
                    displayArtistName = '\x3cspan class="label-highlight">' + displayArtistName + '\x3c/span>';
                    linkClass = 'artist-link label-link';
                }
                if (artist.id && artistSource) {
                    return '\x3ca href="#" class="' + linkClass + '" data-artist-id="' + artist.id + '" data-artist-name="' + safeName + '" data-artist-source="' + artistSource + '">' + displayArtistName + '\x3c/a>';
                }
                return '\x3ca href="#" class="' + linkClass + '" data-artist-name="' + safeName + '" data-artist-source="' + artistSource + '">' + displayArtistName + '\x3c/a>';
            };

            let parts = [];
            if (normalArtists.length > 0) {
                parts.push(normalArtists.map(renderLink).join(' & '));
            } else if (item.artist) {
                parts.push(item.artist.split(/\s*(?:&|,|，)\s*/).map(name => {
                    return '\x3ca href="#" class="artist-link" data-artist-name="' + name.replace(/"/g, '\x26quot;') + '" data-artist-source="' + (item.source || 'apple_cn') + '">' + name + '\x3c/a>';
                }).join(' & '));
            }
            if (labelArtists.length > 0) {
                parts.push(labelArtists.map(renderLink).join(' '));
            }
            artistHTML = parts.join('\x3c/div>\x3cdiv style="margin-top:4px;">');
        } else if (item.artist) {
            artistHTML = item.artist.split(/\s*(?:&|,|，)\s*/).map(name => {
                return '\x3ca href="#" class="artist-link" data-artist-name="' + name.replace(/"/g, '\x26quot;') + '" data-artist-source="' + (item.source || 'apple_cn') + '">' + name + '\x3c/a>';
            }).join(' & ');
        }

        const trackCountVal = item.trackCount || (item.tracks ? item.tracks.length : 0);
        const trackCountHTML = trackCountVal ? ('\x3cdiv>曲目: ' + trackCountVal + '\x3c/div>') : '';
        const releaseDateStr = item.releaseDate ? String(item.releaseDate).split('T')[0] : '';
        const releaseDateHTML = releaseDateStr ? ('\x3cdiv>' + releaseDateStr + '\x3c/div>') : '';

        const tracklistTitle = item.type === 'video' ? '查看/播放' : '点击打开曲目列表';
        const tracklistIcon = item.type === 'video' ? state.ICONS.play : state.ICONS.tracklist;

        const isLossless = traitsArray.includes('lossless') || isHiRes;
        
        const showHiResBtn = item.type === 'playlist' || isHiRes;
        const showLosslessBtn = item.type === 'playlist' || isLossless;

        let qualityBtnsHTML = '';
        if (showHiResBtn) {
            qualityBtnsHTML += '\x3cbutton class="download-view-item" data-quality="hires">Hi-Res\x3c/button>';
        }
        if (showLosslessBtn) {
            qualityBtnsHTML += '\x3cbutton class="download-view-item" data-quality="lossless">Lossless\x3c/button>';
        }
        if (isAtmos) {
            qualityBtnsHTML += '\x3cbutton class="download-view-item" data-quality="atmos">Atmos\x3c/button>';
        }

        const downloadViewHTML = item.type !== 'video'
            ? ('\x3cdiv class="download-view">' +
                qualityBtnsHTML +
                '\x3cbutton class="download-view-back-btn">返回\x3c/button>' +
            '\x3c/div>')
            : '';

        overlayContent = '\x3cdiv class="initial-view" style="display: flex; flex-direction: column; justify-content: space-between; height: 100%;">' +
            '\x3cdiv class="overlay-info">' +
                (artistHTML ? ('\x3cdiv>' + artistHTML + '\x3c/div>') : '') +
                trackCountHTML +
                releaseDateHTML +
            '\x3c/div>' +
            '\x3cdiv class="overlay-actions">' +
                '\x3cdiv class="action-item">\x3ca class="copy-link-btn ' + copyTooltipClass + '" data-tooltip="点击复制专辑链接">' + state.ICONS.copy + '\x3c/a>\x3c/div>' +
                pdfButtonHTML +
                '\x3cdiv class="action-item download-action-container">' + downloadButtonHTML + '\x3c/div>' +
                (item.type === 'album' ? '\x3cdiv class="action-item">\x3ca class="similar-btn tooltip-left" data-tooltip="相似专辑">\x3csvg viewBox="0 0 24 24">\x3cpath d="M4 6H2v14c0 1.1.9 2 2 2h14v-2H4V6zm16-4H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H8V4h12v12z" fill="currentColor"/>\x3c/svg>\x3c/a>\x3c/div>' : '') +
                '\x3cdiv class="action-item">\x3ca class="tracklist-btn ' + tracklistTooltipClass + '" data-tooltip="' + tracklistTitle + '">' + tracklistIcon + '\x3c/a>\x3c/div>' +
            '\x3c/div>' +
        '\x3c/div>' + downloadViewHTML;
    }

    const typeLabel = item.type.charAt(0).toUpperCase() + item.type.slice(1);
    const placeholderImg = "/assets/ipod.jpg";
    const imageUrl = item.coverUrl || placeholderImg;
    const isExplicit = item.contentRating === 'explicit' || (Array.isArray(item.tracks) && item.tracks.some(t => t.contentRating === 'explicit'));
    const explicitBadgeHTML = isExplicit ? '\x3cspan class="explicit-badge">E\x3c/span>' : '';
    let displayName = item.name || (item.type === 'artist' ? '未知歌手' : '未知作品');
    if (displayName.startsWith('厂牌:')) {
        displayName = '\x3cspan class="label-highlight">' + displayName + '\x3c/span>';
    }
    const captionHTML = '\x3cdiv class="cover-caption" title="' + (item.name || '').replace(/"/g, '\x26quot;') + '">' + explicitBadgeHTML + displayName + '\x3c/div>';

    const boxStyle = item.type === 'video' ? (' style="--video-bg: url(\'' + imageUrl + '\');"') : '';

    return '\x3cdiv class="cover-box"' + boxStyle + '>' +
            '\x3cimg src="' + imageUrl + '" loading="lazy" onerror="this.onerror=null;this.src=\'' + placeholderImg + '\';">' +
            '\x3cdiv class="cover-overlay">' + overlayContent + '\x3c/div>' +
            '\x3cspan class="source-badge ' + sourceClass + '">' + sourceText + '\x3c/span>' + qualityBadgeHTML +
        '\x3c/div>' +
        captionHTML;
}

export const TASKBAR_ICONS = {
    minimize: '\x3csvg viewBox="0 0 24 24">\x3cpath d="M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/>\x3c/svg>',
    restore: '\x3csvg viewBox="0 0 24 24">\x3cpath d="M7.41 15.41L12 10.83l4.59 4.58L18 14l-6-6-6 6 1.41 1.41z"/>\x3c/svg>'
};

let lastLiveSpeedTime = 0;

export function showStatusToast(item) {
    const toast = document.getElementById('statusToast');
    if (!toast.querySelector('.taskbar-center')) {
        toast.innerHTML = '\x3cbutton id="toggleTaskbarBtn" class="taskbar-toggle-btn" title="最小化">' + TASKBAR_ICONS.minimize + '\x3c/button>' +
            '\x3cdiv class="taskbar-left">' +
                '\x3cdiv id="queueBadge" class="queue-badge" title="点击查看等待队列">0\x3c/div>' +
                '\x3cdiv id="queuePopup" class="queue-popup">\x3c/div>' +
                '\x3cimg id="taskbar-thumb" class="taskbar-thumb" style="display:none;" />' +
            '\x3c/div>' +
            '\x3cdiv class="taskbar-center">' +
                '\x3cdiv id="taskbar-row1" class="taskbar-row1">\x3c/div>' +
                '\x3cdiv id="taskbar-row2" class="taskbar-row2">' +
                    '\x3cspan id="taskbar-track-progress">0 / 0\x3c/span>' +
                    '\x3cspan id="taskbar-speed">0.00 MB/s\x3c/span>' +
                '\x3c/div>' +
            '\x3c/div>' +
            '\x3cdiv class="taskbar-right">' +
                '\x3cbutton id="cancelDownloadBtn" class="taskbar-cancel-btn">取消下载\x3c/button>' +
            '\x3c/div>' +
            '\x3cdiv id="taskbarTotalProgressFill" class="taskbar-total-progress-fill">\x3c/div>';
    }
    toast.classList.remove('minimized');
    const toggleBtn = document.getElementById('toggleTaskbarBtn');
    if (toggleBtn) {
        toggleBtn.innerHTML = TASKBAR_ICONS.minimize;
        toggleBtn.title = '最小化';
    }
    const cancelBtn = document.getElementById('cancelDownloadBtn');
    if (cancelBtn) cancelBtn.style.display = 'block';
    const thumbElem = document.getElementById('taskbar-thumb');
    if (thumbElem) {
        if (item.coverUrl) {
            thumbElem.src = item.coverUrl.replace(/\{w\}x\{h\}|\d+x\d+/, '150x150');
        } else {
            thumbElem.src = '/assets/ipod.jpg';
        }
        thumbElem.onerror = function() { this.src = '/assets/ipod.jpg'; };
        thumbElem.style.display = 'block';
    }
    const totalFillElem = document.getElementById('taskbarTotalProgressFill');
    if (totalFillElem) totalFillElem.style.width = '0%';
    const row1 = document.getElementById('taskbar-row1');
    if (row1) {
        row1.textContent = item.name || '未知专辑';
    }
    const trackProgElem = document.getElementById('taskbar-track-progress');
    if (trackProgElem) {
        trackProgElem.textContent = (item.completedTracks || 0) + ' / ' + (item.totalTracks || 1);
    }
    lastLiveSpeedTime = 0;
    toast.classList.add('show');
}

export function hideStatusToast() {
    const toast = document.getElementById('statusToast');
    toast.classList.remove('show', 'minimized');
    const popup = document.getElementById('queuePopup');
    if (popup) popup.classList.remove('open');
}

export function updateToastProgress(data) {
    const toast = document.getElementById('statusToast');
    if (!toast.classList.contains('show')) {
        return;
    }
    const row1 = document.getElementById('taskbar-row1');
    const trackProgElem = document.getElementById('taskbar-track-progress');
    const speedElem = document.getElementById('taskbar-speed');
    const totalFillElem = document.getElementById('taskbarTotalProgressFill');
    const thumbElem = document.getElementById('taskbar-thumb');

    if (data.coverUrl !== undefined && thumbElem) {
        if (data.coverUrl) {
            thumbElem.src = data.coverUrl.replace(/\{w\}x\{h\}|\d+x\d+/, '150x150');
        } else {
            thumbElem.src = '/assets/ipod.jpg';
        }
        thumbElem.onerror = function() { this.src = '/assets/ipod.jpg'; };
        thumbElem.style.display = 'block';
    }

    if (data.albumName !== undefined && row1) {
        row1.textContent = data.albumName;
    }
    
    if (data.completedTracks !== undefined && data.totalTracks !== undefined && trackProgElem) {
        trackProgElem.textContent = data.completedTracks + ' / ' + data.totalTracks;
        if (totalFillElem && data.totalTracks > 0) {
            totalFillElem.style.width = ((data.completedTracks / data.totalTracks) * 100) + '%';
        }
    }

    if (data.percent !== undefined) {
        if (typeof data.percent === 'number' && totalFillElem && trackProgElem && trackProgElem.textContent.endsWith(' / 1')) {
            totalFillElem.style.width = data.percent + '%';
        }
    }

    if (speedElem) {
        const now = Date.now();
        if (data.status === 'finished' || data.status === 'error') {
            lastLiveSpeedTime = 0;
            if (data.speed !== undefined) {
                speedElem.textContent = data.speed;
            } else if (data.status === 'error') {
                speedElem.textContent = '0.0 KB/s';
            }
        } else if (data.speed !== undefined) {
            const speedStr = String(data.speed);
            const isRate = speedStr.includes('MB/s') || speedStr.includes('KB/s');
            if (isRate) {
                if (parseFloat(speedStr) > 0) {
                    lastLiveSpeedTime = now;
                }
                speedElem.textContent = speedStr;
            } else if (typeof data.percent === 'string' || now - lastLiveSpeedTime > 1500) {
                speedElem.textContent = speedStr;
            }
        }
    }

    if (data.status === 'error' && row1) {
        row1.innerHTML = '\x3cspan style="color:#ff5555">错误: ' + (data.error || '未知') + '\x3c/span>';
    }

    const cancelBtn = document.getElementById('cancelDownloadBtn');
    if (cancelBtn) {
        if (data.status === 'finished' || data.status === 'error') {
            cancelBtn.style.display = 'none';
        } else if (data.status === 'running') {
            cancelBtn.style.display = 'block';
        }
    }
}

export function updateQueueUI(queueList) {
    const badge = document.getElementById('queueBadge');
    const popup = document.getElementById('queuePopup');
    if (!badge || !popup) return;
    badge.textContent = queueList.length;
    if (queueList.length === 0) {
        popup.innerHTML = '\x3cdiv style="color:var(--text-secondary); text-align:center; padding:8px; font-size:0.85em;">暂无排队任务\x3c/div>';
    } else {
        popup.innerHTML = queueList.map((qItem, idx) => {
            return '\x3cdiv class="queue-item">' +
                '\x3cspan class="queue-item-title">' + (idx + 1) + '. ' + qItem.title + '\x3c/span>' +
                '\x3cbutton class="queue-cancel-btn" data-queue-id="' + qItem.id + '">取消下载\x3c/button>' +
            '\x3c/div>';
        }).join('');
    }
}