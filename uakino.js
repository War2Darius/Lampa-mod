/*
  UAKino — плагін для Lampa (окремий, не частина "Онлайн Мод")

  Схема:
    uakino.best (пошук / сторінка фільму)
      -> список озвучок <li data-file="https://ashdi.vip/vod/ID" data-voice="...">
      -> https://ashdi.vip/vod/ID?nopl&   (Playerjs)
      -> file:'.../index.m3u8'  +  subtitle:"[Українські]...vtt"
      -> Lampa.Player

  Версія 1.0.0 — тільки фільми. Серіали — наступна версія.
*/

(function () {
  'use strict';

  var VERSION = '1.1.0';
  var COMPONENT = 'uakino';
  var DEFAULT_DOMAIN = 'https://uakino.best';

  var started = false;
  var cache = {
    search: {},
    page: {},
    stream: {}
  };

  /* ------------------------------------------------------------------ */
  /*  Дрібні утиліти                                                     */
  /* ------------------------------------------------------------------ */

  function get(name, def) {
    var value = Lampa.Storage.get(name);
    return (value === undefined || value === null || value === '') ? def : value;
  }

  function log() {
    if (get('uakino_debug', false) !== true) return;
    if (!window.console) return;
    var args = Array.prototype.slice.call(arguments);
    args.unshift('[UAKino]');
    console.log.apply(console, args);
  }

  // Коротке повідомлення на екран — щоб бачити діагностику на ТБ без консолі
  function trace(message) {
    log(message);
    if (get('uakino_debug', false) === true && Lampa.Noty && Lampa.Noty.show) {
      Lampa.Noty.show('UAKino: ' + message);
    }
  }

  function domain() {
    var value = String(get('uakino_domain', DEFAULT_DOMAIN)).trim();
    if (!value) value = DEFAULT_DOMAIN;
    if (!/^https?:\/\//.test(value)) value = 'https://' + value;
    return value.replace(/\/+$/, '');
  }

  function decode(text) {
    return String(text === undefined || text === null ? '' : text)
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#0?39;/g, "'")
      .replace(/&laquo;/g, '\u00ab')
      .replace(/&raquo;/g, '\u00bb')
      .replace(/&mdash;/g, '\u2014')
      .replace(/&ndash;/g, '\u2013')
      .replace(/&#(\d+);/g, function (_, code) {
        return String.fromCharCode(parseInt(code, 10));
      });
  }

  function text(html) {
    return decode(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  }

  function normalize(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[\u00ab\u00bb"'`\u2019\u2018]/g, '')
      .replace(/[:\-\u2013\u2014.,!?()[\]{}\/\\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function absolute(url) {
    if (!url) return '';
    if (/^https?:\/\//.test(url)) return url;
    if (url.charAt(0) === '/') return domain() + url;
    return domain() + '/' + url;
  }

  function isSeriesUrl(url) {
    return /\/seriesss\//.test(url) ||
      /\/anime-series\//.test(url) ||
      /-\d+-sezon(\.html)?$/.test(url);
  }

  function isBlocked(html) {
    if (!html) return true;
    return /Just a moment|Attention Required|cf-browser-verification|Enable JavaScript and cookies/i.test(html) &&
      !/movie-item|dle-content/i.test(html);
  }

  function notify(message) {
    log('notify:', message);
    if (Lampa.Noty && Lampa.Noty.show) Lampa.Noty.show(message);
  }

  function loading(show) {
    if (!Lampa.Loading) return;
    if (show) Lampa.Loading.start();
    else Lampa.Loading.stop();
  }

  function toggleController() {
    if (Lampa.Controller && Lampa.Controller.toggle) Lampa.Controller.toggle('content');
  }

  /* ------------------------------------------------------------------ */
  /*  Мережа (з підтримкою проксі)                                       */
  /* ------------------------------------------------------------------ */

  /*
    Налаштування uakino_proxy:
      - порожньо            -> прямий запит (Android-застосунок Lampa ходить повз CORS)
      - містить {url}       -> підставляється encodeURIComponent(url)
      - закінчується на =/?  -> url додається в кінці як encodeURIComponent
      - інакше              -> url додається в кінці як є (формат mod.json: proxy + url)
  */
  function proxify(url) {
    var proxy = String(get('uakino_proxy', '')).trim();
    if (!proxy) return url;

    if (proxy.indexOf('{url}') !== -1) {
      return proxy.replace('{url}', encodeURIComponent(url));
    }
    if (/[=?]$/.test(proxy)) {
      return proxy + encodeURIComponent(url);
    }
    return proxy + url;
  }

  function request(url, options, onOk, onError, extra) {
    options = options || {};
    extra = extra || {};

    var network = new Lampa.Reguest();
    var finalUrl = proxify(url);

    network.timeout(options.timeout || 20000);
    log('GET', finalUrl);

    var headers = options.headers || {};
    if (extra.referer) headers.Referer = extra.referer;

    network.silent(finalUrl, function (body) {
      if (isBlocked(body)) {
        log('blocked:', url);
        if (onError) onError('blocked');
        return;
      }
      onOk(body);
    }, function (a, b) {
      var status = 0;
      try {
        status = (a && a.status) || (a && a.target && a.target.status) || 0;
      } catch (e) {}

      log('error:', url, 'status:', status, a, b);

      // 403 = Cloudflare-челендж, решта — мережа/CORS
      if (onError) onError(status === 403 ? 'blocked' : 'network');
    }, false, {
      dataType: 'text',
      headers: headers
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Парсери                                                           */
  /* ------------------------------------------------------------------ */

  function parseSearch(html) {
    var items = [];
    var blocks = String(html).split('<div class="movie-item');

    for (var i = 1; i < blocks.length; i++) {
      var block = blocks[i];

      var link = /<a class="movie-title"\s+href="([^"]+)"\s*>([\s\S]*?)<\/a>/.exec(block);
      if (!link) continue;

      var url = decode(link[1]);
      if (!/\/(filmy|seriesss|animeukr)\//.test(url)) continue; // відсікаємо /news/

      var title = text(link[2]);
      if (!title) continue;

      var poster = /<img class="uk-cls-card-poster"[^>]*src="([^"]+)"/.exec(block);
      var quality = /<div class="full-quality">([\s\S]*?)<\/div>/.exec(block);
      var year = /Рік виходу:[\s\S]{0,300}?deck-value[^>]*>[\s\S]{0,80}?(\d{4})/.exec(block);

      items.push({
        title: title,
        url: url,
        poster: poster ? absolute(decode(poster[1])) : '',
        quality: quality ? text(quality[1]) : '',
        year: year ? year[1] : '',
        series: isSeriesUrl(url)
      });
    }

    return items;
  }

  function parseMoviePage(html) {
    var result = {
      title: '',
      original: '',
      poster: '',
      voices: [],
      suffix: 'nopl&'
    };

    var title = /class="solototle"[^>]*>([\s\S]*?)<\/span>/.exec(html);
    if (title) result.title = text(title[1]);

    var original = /class="origintitle"[^>]*>\s*<i>([\s\S]*?)<\/i>/.exec(html);
    if (original) result.original = text(original[1]);

    var poster = /property="og:image"\s+content="([^"]+)"/.exec(html);
    if (poster) result.poster = decode(poster[1]);

    var suffix = /playlist_iframe_suffix\s*=\s*'([^']*)'/.exec(html);
    if (suffix) result.suffix = suffix[1];

    var itemRe = /<li\b([^>]*data-file="[^"]+"[^>]*)>/g;
    var match;
    while ((match = itemRe.exec(html))) {
      var attrs = match[1];
      var file = /data-file="([^"]+)"/.exec(attrs);
      var voice = /data-voice="([^"]*)"/.exec(attrs);
      if (!file) continue;

      result.voices.push({
        file: decode(file[1]),
        voice: voice ? decode(voice[1]) : ''
      });
    }

    return result;
  }

  function parseSubtitles(raw) {
    var list = [];
    if (!raw) return false;

    String(raw).split(/\s*,\s*(?=\[)/).forEach(function (part) {
      var match = /^\[([^\]]*)\]\s*(.+)$/.exec(part.trim());
      if (!match) {
        if (/^https?:\/\//.test(part.trim())) {
          list.push({ label: 'Субтитри', url: part.trim() });
        }
        return;
      }
      list.push({
        label: match[1] || 'Субтитри',
        url: match[2].trim()
      });
    });

    return list.length ? list : false;
  }

  function parsePlayer(html) {
    var result = {
      file: '',
      poster: '',
      subtitles: false,
      isList: false
    };

    var file = /file\s*:\s*'([^']+)'/.exec(html) || /file\s*:\s*"([^"]+)"/.exec(html);
    if (file) {
      result.file = decode(file[1]).replace(/\\\//g, '/');
      if (result.file.charAt(0) === '[') result.isList = true;
    }

    var poster = /poster\s*:\s*"([^"]+)"/.exec(html) || /poster\s*:\s*'([^']+)'/.exec(html);
    if (poster) result.poster = decode(poster[1]).replace(/\\\//g, '/');

    var subtitles = /subtitle\s*:\s*"([^"]*)"/.exec(html) || /subtitle\s*:\s*'([^']*)'/.exec(html);
    if (subtitles) result.subtitles = parseSubtitles(decode(subtitles[1]));

    return result;
  }

  /* ------------------------------------------------------------------ */
  /*  Пошук                                                             */
  /* ------------------------------------------------------------------ */

  function searchOnce(query, onOk, onError) {
    var key = normalize(query);
    var cached = cache.search[key];
    if (cached && (Date.now() - cached.time) < 5 * 60 * 1000) {
      return onOk(cached.items);
    }

    var url = domain() + '/index.php?do=search&subaction=search' +
      '&search_start=0&full_search=0&story=' + encodeURIComponent(query);

    request(url, { timeout: 20000 }, function (html) {
      var items = parseSearch(html);
      trace('пошук «' + query + '»: ' + items.length);

      cache.search[key] = { time: Date.now(), items: items };
      onOk(items);
    }, onError, { referer: domain() + '/' });
  }

  function score(query, item, movieYear) {
    var q = normalize(query);
    var t = normalize(item.title);
    if (!q || !t) return 0;

    var points = 0;

    if (q === t) {
      points += 100;
    } else if (t.indexOf(q) === 0) {
      points += 60;
    } else if (t.indexOf(q) !== -1) {
      points += 40;
    } else {
      var queryWords = q.split(' ');
      var titleWords = t.split(' ');
      var hits = queryWords.filter(function (word) {
        return word.length > 2 && titleWords.indexOf(word) !== -1;
      }).length;

      if (!hits) return 0;
      points += Math.round(30 * hits / queryWords.length);
    }

    var year = parseInt(item.year, 10);
    if (movieYear && year) {
      if (year === movieYear) points += 25;
      else if (Math.abs(year - movieYear) <= 1) points += 10;
    }

    return points;
  }

  function rank(items, query, movieYear) {
    return items
      .map(function (item) {
        item.score = score(query, item, movieYear);
        return item;
      })
      .filter(function (item) {
        return item.score > 0;
      })
      .sort(function (a, b) {
        return b.score - a.score;
      });
  }

  function searchMovie(movie, onOk, onError) {
    var queries = [movie.title];
    var original = movie.original_title || movie.originalTitle;

    if (original && normalize(original) !== normalize(movie.title)) {
      queries.push(original);
    }

    var year = parseInt(movie.year, 10) || 0;
    var index = 0;

    function next() {
      if (index >= queries.length) return onOk([]);

      var query = queries[index++];
      searchOnce(query, function (items) {
        if (!items.length) return next();
        onOk(rank(items, query, year));
      }, onError);
    }

    next();
  }

  /* ------------------------------------------------------------------ */
  /*  Резолв і відтворення                                              */
  /* ------------------------------------------------------------------ */

  function pickVoice(voices) {
    var preferred = String(get('uakino_voice', '')).trim().toLowerCase();

    if (preferred) {
      for (var i = 0; i < voices.length; i++) {
        if (String(voices[i].voice).toLowerCase().indexOf(preferred) !== -1) {
          return voices[i];
        }
      }
    }

    return voices[0];
  }

  function chooseVoice(voices, onPick, onError) {
    if (get('uakino_ask_voice', false) !== true || voices.length < 2) {
      return onPick(pickVoice(voices));
    }

    Lampa.Select.show({
      title: 'Оберіть озвучку',
      items: voices.map(function (voice) {
        return {
          title: voice.voice || 'Озвучка',
          onSelect: function () {
            onPick(voice);
          }
        };
      }),
      onBack: function () {
        toggleController();
        if (onError) onError('cancel');
      }
    });
  }

  function resolveStream(item, onOk, onError) {
    if (cache.stream[item.url]) return onOk(cache.stream[item.url]);

    var page = cache.page[item.url];

    if (page && page.voices.length) {
      return pickAndLoad(page);
    }

    request(item.url, { timeout: 20000 }, function (html) {
      var parsed = parseMoviePage(html);
      cache.page[item.url] = parsed;

      trace('сторінка: ' + parsed.title + ', озвучок: ' + parsed.voices.length);

      if (!parsed.voices.length) {
        notify('На сторінці не знайдено плеєра');
        if (onError) onError('novoice');
        return;
      }

      pickAndLoad(parsed);
    }, function (error) {
      if (error === 'blocked') {
        notify('uakino.best заблоковано (Cloudflare). Вкажіть проксі в налаштуваннях UAKino.');
      } else {
        notify('Не вдалось відкрити сторінку фільму');
      }
      if (onError) onError(error);
    }, { referer: domain() + '/' });

    function pickAndLoad(parsedPage) {
      chooseVoice(parsedPage.voices, function (voice) {
        loadEmbed(voice, parsedPage, 0);
      }, onError);
    }

    function loadEmbed(voice, parsedPage, attempt) {
      var base = voice.file;
      var separator = base.indexOf('?') === -1 ? '?' : '&';
      var embed = base + separator + (parsedPage.suffix || 'nopl&');

      request(embed, { timeout: 20000 }, function (html) {
        var player = parsePlayer(html);

        trace('плеєр: ' + (player.file ? 'посилання отримано' : 'порожньо'));

        if (player.isList) {
          notify('Це серіал — підтримка буде в наступній версії');
          if (onError) onError('series');
          return;
        }

        if (!player.file) {
          if (attempt === 0) return loadEmbed(voice, parsedPage, 1);
          notify('Не вдалось отримати посилання на відео');
          if (onError) onError('nostream');
          return;
        }

        var stream = {
          url: player.file,
          poster: player.poster || parsedPage.poster || item.poster,
          subtitles: player.subtitles,
          voice: voice.voice,
          title: parsedPage.title || item.title
        };

        cache.stream[item.url] = stream;
        onOk(stream);
      }, function (error) {
        if (attempt === 0) return loadEmbed(voice, parsedPage, 1);
        notify('Плеєр недоступний');
        if (onError) onError(error);
      }, { referer: item.url });
    }
  }

  function play(item) {
    loading(true);

    resolveStream(item, function (stream) {
      loading(false);

      var title = stream.title || item.title;
      var playable = {
        title: title,
        url: stream.url,
        poster: stream.poster,
        subtitles: stream.subtitles
      };

      if (Lampa.Timeline && Lampa.Utils && Lampa.Utils.hash) {
        try {
          playable.timeline = Lampa.Timeline.view(Lampa.Utils.hash('uakino_' + title));
        } catch (e) {}
      }

      log('play:', playable);

      Lampa.Player.play(playable);

      if (Lampa.Player.playlist) {
        Lampa.Player.playlist([playable]);
      }
    }, function () {
      loading(false);
    });
  }

  /* ------------------------------------------------------------------ */
  /*  UI: кнопка на картці + список результатів                          */
  /* ------------------------------------------------------------------ */

  function showResults(movie, items) {
    Lampa.Select.show({
      title: 'UAKino: оберіть фільм',
      items: items.map(function (item) {
        return {
          title: item.title,
          subtitle: [item.quality, item.year].filter(Boolean).join(' \u2022 '),
          poster: item.poster,
          onSelect: function () {
            if (item.series) {
              notify('Це серіал — підтримка буде в наступній версії');
              return;
            }
            play(item);
          }
        };
      }),
      onBack: function () {
        toggleController();
      }
    });
  }

  /*
    Спроба пройти Cloudflare всередині Lampa: показуємо сторінку сайту в iframe,
    челендж виконується у WebView і ставить cookie cf_clearance.
    Далі кожні 3 с перевіряємо, чи сайт уже віддає HTML.
  */
  function passChallenge(onPass, onFail) {
    var overlayId = 'uakino-challenge';

    $('#' + overlayId).remove();

    var overlay = $(
      '<div id="' + overlayId + '" style="position:fixed;left:0;top:0;right:0;bottom:0;z-index:99999;background:#000;display:flex;flex-direction:column">' +
        '<div style="padding:0.8em 1.2em;color:#fff;font-size:1.1em">UAKino: проходимо перевірку Cloudflare. Вікно закриється саме.</div>' +
        '<iframe src="' + domain() + '/" style="flex:1;width:100%;border:0;background:#fff"></iframe>' +
        '<div class="uakino-challenge-close selector" tabindex="0" style="padding:0.6em 1.2em;color:#f66;font-size:1em">Закрити</div>' +
      '</div>'
    );

    $('body').append(overlay);

    var finished = false;
    var tries = 0;

    function finish(ok) {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      overlay.remove();
      if (ok) onPass();
      else onFail();
      toggleController();
    }

    overlay.find('.uakino-challenge-close').on('click', function () {
      finish(false);
    }).on('hover:enter', function () {
      finish(false);
    });

    var timer = setInterval(function () {
      tries++;

      if (tries > 15) return finish(false);

      request(domain() + '/', { timeout: 8000 }, function () {
        finish(true);
      }, function () {});
    }, 3000);
  }

  function openMovie(movie, retried) {
    if (!movie || !movie.title) return;

    loading(true);

    searchMovie(movie, function (items) {
      loading(false);

      var movies = items.filter(function (item) {
        return !item.series;
      });

      log('candidates:', items.length, '| movies:', movies.length);

      if (!movies.length) {
        notify(items.length ? 'Знайдено лише серіали' : 'UAKino: нічого не знайдено');
        return;
      }

      if (movies.length === 1) return play(movies[0]);

      if (movies[0].score >= 100) return play(movies[0]);

      showResults(movie, movies);
    }, function (error) {
      loading(false);

      trace('помилка запиту: ' + error);

      if (!retried && (error === 'blocked' || error === 'network')) {
        return passChallenge(function () {
          openMovie(movie, true);
        }, function () {
          notify('Cloudflare не пропустив. Запустіть uakino-proxy на ПК і вкажіть проксі в налаштуваннях UAKino.');
        });
      }

      if (error === 'blocked') {
        notify('uakino.best заблоковано (Cloudflare). Вкажіть проксі в налаштуваннях UAKino.');
      } else {
        notify('UAKino: помилка пошуку (' + error + ')');
      }
    });
  }

  var BUTTON = '<div class="full-start__button selector view--uakino">' +
    '<svg viewBox="0 0 24 24" width="1.4em" height="1.4em" fill="currentColor">' +
    '<path d="M8 5v14l11-7z"/>' +
    '</svg>' +
    '<span>UAKino</span>' +
    '</div>';

  function addButton(e) {
    if (!e.data || !e.data.movie) return;

    var render = e.object.activity.render();

    if (render.find('.view--uakino').length) return;

    var button = $(BUTTON);

    button.on('hover:enter', function () {
      openMovie(e.data.movie);
    });

    var torrent = render.find('.view--torrent').first();
    var online = render.find('.view--online_mod').first();
    var container = render.find('.full-start__buttons').first();

    if (torrent.length) torrent.after(button);
    else if (online.length) online.after(button);
    else if (container.length) container.append(button);
    else render.find('.full-start').first().append(button);
  }

  /* ------------------------------------------------------------------ */
  /*  Налаштування                                                      */
  /* ------------------------------------------------------------------ */

  function initSettings() {
    if (Lampa.SettingsApi.getComponent(COMPONENT)) return;

    var icon = '<svg viewBox="0 0 24 24" fill="currentColor">' +
      '<path d="M8 5v14l11-7z"/></svg>';

    Lampa.SettingsApi.addComponent({
      component: COMPONENT,
      icon: icon,
      name: 'UAKino'
    });

    Lampa.SettingsApi.addParam({
      component: COMPONENT,
      param: {
        name: 'uakino_domain',
        type: 'input',
        placeholder: DEFAULT_DOMAIN,
        values: '',
        default: DEFAULT_DOMAIN
      },
      field: {
        name: 'Домен',
        description: 'Наприклад ' + DEFAULT_DOMAIN
      }
    });

    Lampa.SettingsApi.addParam({
      component: COMPONENT,
      param: {
        name: 'uakino_proxy',
        type: 'input',
        placeholder: 'https://proxy.example/?url={url}',
        values: '',
        default: ''
      },
      field: {
        name: 'Проксі',
        description: 'Порожньо — напряму. Підтримує {url}. Потрібно, якщо Cloudflare блокує запити.'
      }
    });

    Lampa.SettingsApi.addParam({
      component: COMPONENT,
      param: {
        name: 'uakino_voice',
        type: 'input',
        placeholder: 'Наприклад: Так Треба',
        values: '',
        default: ''
      },
      field: {
        name: 'Бажана озвучка',
        description: 'Частина назви озвучки. Порожньо — перша зі списку.'
      }
    });

    Lampa.SettingsApi.addParam({
      component: COMPONENT,
      param: {
        name: 'uakino_ask_voice',
        type: 'trigger',
        default: false
      },
      field: {
        name: 'Питати озвучку',
        description: 'Показувати список озвучок перед відтворенням'
      }
    });

    Lampa.SettingsApi.addParam({
      component: COMPONENT,
      param: {
        name: 'uakino_debug',
        type: 'trigger',
        default: false
      },
      field: {
        name: 'Режим налагодження',
        description: 'Логи в консолі (потрібні для діагностики на ТБ)'
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /*  Старт                                                             */
  /* ------------------------------------------------------------------ */

  function startPlugin() {
    if (started) return;
    if (!window.Lampa || !Lampa.Listener) return;

    started = true;

    Lampa.Manifest.plugins = {
      type: 'video',
      version: VERSION,
      name: 'UAKino',
      description: 'Фільми з uakino.best',
      component: COMPONENT,
      onContextMenu: function () {
        return {
          name: 'Дивитись на UAKino',
          description: ''
        };
      },
      onContextLauch: function (object) {
        openMovie(object);
      }
    };

    Lampa.Listener.follow('full', function (e) {
      if (e.type === 'complite') {
        try {
          addButton(e);
        } catch (error) {
          log('addButton error:', error);
        }
      }
    });

    initSettings();

    log('started v' + VERSION + ', domain: ' + domain());
  }

  function boot() {
    try {
      startPlugin();
    } catch (error) {
      if (window.console) console.error('[UAKino] boot error:', error);
    }
  }

  // Діагностика з консолі Lampa: window.UAKino.search('матриця')
  window.UAKino = {
    version: VERSION,
    domain: domain,
    search: searchOnce,
    parseSearch: parseSearch,
    parseMoviePage: parseMoviePage,
    parsePlayer: parsePlayer,
    openMovie: openMovie
  };

  if (window.appready) {
    boot();
  } else if (window.Lampa && Lampa.Listener) {
    Lampa.Listener.follow('app', function (e) {
      if (e.type === 'ready') boot();
    });
  } else {
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (window.appready || (window.Lampa && Lampa.Listener)) {
        clearInterval(timer);
        boot();
      } else if (tries > 100) {
        clearInterval(timer);
      }
    }, 300);
  }

})();
