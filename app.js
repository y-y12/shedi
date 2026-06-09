(function () {
  'use strict';

  // =========================================================================
  // CONFIG — All tunable constants
  // =========================================================================
  const CONFIG = {
    FFT_SIZE: 4096,
    SNORE_FREQ_MIN: 20,          // Hz — lower bound of snore frequency range
    SNORE_FREQ_MAX: 300,         // Hz — upper bound of snore frequency range
    DEFAULT_SENSITIVITY: 0.50,   // entry threshold (0.10 – 0.90)
    HYSTERESIS_MARGIN: 0.05,     // exit threshold = entry threshold − margin
    DEFAULT_MIN_VOLUME: 0.05,    // minimum average power before any detection fires
    MIN_DURATION_MS: 500,        // how many ms a potential snore must persist
    COOLDOWN_MS: 3000,           // minimum gap between vibrations
    VIBRATE_PATTERN: [200, 100, 200, 100, 200], // 3 short bursts
    CANVAS_BAR_COUNT: 256,
    CANVAS_DRAW_INTERVAL_MS: 33, // ~30 fps
    MAX_LOG_ENTRIES: 50,
  };

  // =========================================================================
  // STATE — Mutable runtime state
  // =========================================================================
  const STATE = {
    // Audio
    audioCtx: null,
    microphoneStream: null,
    analyser: null,

    // Frequency bin boundaries (computed at runtime from sampleRate)
    freqPerBin: 0,
    binLow: 0,
    binHigh: 0,

    // Detection
    isListening: false,
    isSnoring: false,
    sustainedFrames: 0,
    framesNeeded: 0,
    snoreCount: 0,
    lastSnoreTime: null,

    // Thresholds (user-adjustable)
    snoreThresholdOn: CONFIG.DEFAULT_SENSITIVITY,
    snoreThresholdOff: CONFIG.DEFAULT_SENSITIVITY - CONFIG.HYSTERESIS_MARGIN,
    minVolume: CONFIG.DEFAULT_MIN_VOLUME,

    // Timing
    lastFrameTime: 0,
    frameDeltaMs: 0,
    lastVibrateTime: 0,
    animationFrameId: null,
  };

  // =========================================================================
  // DOM — Cached element references (populated in initDOM)
  // =========================================================================
  const DOM = {};

  function initDOM() {
    DOM.btnStart = document.getElementById('btn-start');
    DOM.btnStop = document.getElementById('btn-stop');
    DOM.statusIndicator = document.getElementById('status-indicator');
    DOM.statusText = document.getElementById('status-text');
    DOM.statusDot = document.querySelector('.status-dot');

    DOM.sensitivitySlider = document.getElementById('sensitivity');
    DOM.sensitivityValue = document.getElementById('sensitivity-value');
    DOM.minVolumeSlider = document.getElementById('min-volume');
    DOM.minVolumeValue = document.getElementById('min-volume-value');

    DOM.canvas = document.getElementById('spectrum-canvas');
    DOM.canvasCtx = DOM.canvas.getContext('2d');

    DOM.snoreIndicator = document.getElementById('snore-indicator');
    DOM.snoreCount = document.getElementById('snore-count');
    DOM.lastSnoreTime = document.getElementById('last-snore-time');

    DOM.snoreLog = document.getElementById('snore-log');

    DOM.compatWarning = document.getElementById('compat-warning');
    DOM.compatDetails = document.getElementById('compat-details');
  }

  // =========================================================================
  // COMPATIBILITY CHECK
  // =========================================================================
  function checkCompatibility() {
    const issues = [];

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      issues.push('麦克风访问 (getUserMedia) 不被当前浏览器支持。请使用 Chrome、Firefox 或 Edge 最新版本。');
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      issues.push('Web Audio API 不被当前浏览器支持。请升级浏览器。');
    }

    if (!navigator.vibrate) {
      // Non-blocking — vibration is optional
      console.warn('[SnoreDetector] Vibration API 不可用，将使用视觉闪烁作为降级方案。');
      addLogEntry('震动功能不可用（当前浏览器不支持），将使用视觉闪烁替代');
    }

    if (issues.length > 0) {
      DOM.compatWarning.classList.remove('hidden');
      DOM.compatDetails.innerHTML = '';
      issues.forEach(function (issue) {
        var li = document.createElement('li');
        li.textContent = issue;
        DOM.compatDetails.appendChild(li);
      });
      DOM.btnStart.disabled = true;
      setUIState('error', issues[0]);
      return false;
    }
    return true;
  }

  // =========================================================================
  // EVENT BINDING
  // =========================================================================
  function bindEvents() {
    DOM.btnStart.addEventListener('click', startListening);
    DOM.btnStop.addEventListener('click', stopListening);

    DOM.sensitivitySlider.addEventListener('input', function () {
      var val = parseFloat(DOM.sensitivitySlider.value);
      DOM.sensitivityValue.textContent = val.toFixed(2);
      STATE.snoreThresholdOn = val;
      STATE.snoreThresholdOff = Math.max(0.01, val - CONFIG.HYSTERESIS_MARGIN);
    });

    DOM.minVolumeSlider.addEventListener('input', function () {
      var val = parseFloat(DOM.minVolumeSlider.value);
      DOM.minVolumeValue.textContent = val.toFixed(2);
      STATE.minVolume = val;
    });

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('beforeunload', cleanup);
  }

  // =========================================================================
  // CANVAS INITIALIZATION
  // =========================================================================
  function initCanvas() {
    var ctx = DOM.canvasCtx;
    ctx.fillStyle = CONFIG.CANVAS_BG || '#000';
    ctx.fillRect(0, 0, DOM.canvas.width, DOM.canvas.height);

    // Draw initial message
    ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
    ctx.font = '14px ' + getComputedStyle(document.body).fontFamily;
    ctx.textAlign = 'center';
    ctx.fillText('点击「开始监听」以查看频谱', DOM.canvas.width / 2, DOM.canvas.height / 2);
    ctx.textAlign = 'start';
  }

  // =========================================================================
  // AUDIO PIPELINE — startListening
  // =========================================================================
  async function startListening() {
    try {
      // 1. Request microphone
      var stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      STATE.microphoneStream = stream;

      // 2. Create or resume AudioContext
      if (!STATE.audioCtx) {
        var AudioCtx = window.AudioContext || window.webkitAudioContext;
        STATE.audioCtx = new AudioCtx();
      }
      if (STATE.audioCtx.state === 'suspended') {
        await STATE.audioCtx.resume();
      }

      // 3. Build audio graph: source → analyser
      var source = STATE.audioCtx.createMediaStreamSource(stream);
      STATE.analyser = STATE.audioCtx.createAnalyser();
      STATE.analyser.fftSize = CONFIG.FFT_SIZE;
      STATE.analyser.smoothingTimeConstant = 0.5;
      source.connect(STATE.analyser);

      // 4. Compute frequency bin boundaries dynamically
      var sampleRate = STATE.audioCtx.sampleRate;
      STATE.freqPerBin = sampleRate / CONFIG.FFT_SIZE;
      STATE.binLow = Math.floor(CONFIG.SNORE_FREQ_MIN / STATE.freqPerBin);
      STATE.binHigh = Math.ceil(CONFIG.SNORE_FREQ_MAX / STATE.freqPerBin);

      // 5. Frames needed for MIN_DURATION_MS (~60 fps → 16.67ms/frame)
      STATE.framesNeeded = Math.ceil(CONFIG.MIN_DURATION_MS / 16.67);

      // 6. Reset detection state
      STATE.isSnoring = false;
      STATE.sustainedFrames = 0;
      STATE.lastFrameTime = performance.now();
      STATE.lastVibrateTime = 0;

      // 7. Start the analysis loop
      STATE.isListening = true;
      STATE.animationFrameId = requestAnimationFrame(analysisLoop);

      // 8. Update UI
      setUIState('listening');
      DOM.snoreIndicator.textContent = '未检测到鼾声';
      DOM.snoreIndicator.className = 'snore-inactive';
      addLogEntry('开始监听');

    } catch (err) {
      handleMicError(err);
    }
  }

  // =========================================================================
  // AUDIO PIPELINE — stopListening
  // =========================================================================
  function stopListening() {
    setUIState('idle');

    if (STATE.animationFrameId) {
      cancelAnimationFrame(STATE.animationFrameId);
      STATE.animationFrameId = null;
    }

    if (STATE.microphoneStream) {
      STATE.microphoneStream.getTracks().forEach(function (track) {
        track.stop();
      });
      STATE.microphoneStream = null;
    }

    if (STATE.audioCtx && STATE.audioCtx.state !== 'closed') {
      STATE.audioCtx.close();
      STATE.audioCtx = null;
      STATE.analyser = null;
    }

    STATE.isListening = false;
    STATE.isSnoring = false;
    STATE.sustainedFrames = 0;

    DOM.snoreIndicator.textContent = '已停止';
    DOM.snoreIndicator.className = 'snore-inactive';
    addLogEntry('停止监听');
  }

  // =========================================================================
  // ERROR HANDLING — handleMicError
  // =========================================================================
  function handleMicError(err) {
    var message;
    switch (err.name) {
      case 'NotAllowedError':
      case 'PermissionDeniedError':
        message = '麦克风权限被拒绝。请在浏览器设置中允许麦克风访问后重试。';
        break;
      case 'NotFoundError':
        message = '未找到麦克风设备。请连接麦克风后重试。';
        break;
      case 'NotReadableError':
        message = '麦克风被其他应用占用。请关闭其他使用麦克风的应用后重试。';
        break;
      default:
        message = '麦克风错误：' + (err.message || '未知错误');
    }
    setUIState('error', message);
    addLogEntry('错误: ' + message);
  }

  // =========================================================================
  // MAIN ANALYSIS LOOP
  // =========================================================================
  function analysisLoop(timestamp) {
    if (!STATE.isListening) return;

    // Compute delta time
    if (STATE.lastFrameTime) {
      STATE.frameDeltaMs = timestamp - STATE.lastFrameTime;
    }
    STATE.lastFrameTime = timestamp;

    // Get frequency data
    var bufferLength = STATE.analyser.frequencyBinCount; // FFT_SIZE / 2 = 2048
    var frequencyData = new Uint8Array(bufferLength);
    STATE.analyser.getByteFrequencyData(frequencyData);

    // Run detection
    detectSnore(frequencyData);

    // Draw spectrum (throttled internally)
    drawSpectrum(frequencyData);

    // Continue loop
    STATE.animationFrameId = requestAnimationFrame(analysisLoop);
  }

  // =========================================================================
  // CORE DETECTION ALGORITHM — detectSnore
  // =========================================================================
  function detectSnore(frequencyData) {
    // === STEP 1: Energy in snore frequency range (20–300 Hz) ===
    var lowFreqEnergy = 0;
    var snoreBinCount = STATE.binHigh - STATE.binLow + 1;
    if (snoreBinCount <= 0) return; // safety guard

    for (var i = STATE.binLow; i <= STATE.binHigh; i++) {
      var normalized = frequencyData[i] / 255;
      lowFreqEnergy += normalized * normalized;
    }
    lowFreqEnergy /= snoreBinCount; // average power in snore band

    // === STEP 2: Total energy across all bins ===
    var totalEnergy = 0;
    for (var j = 0; j < frequencyData.length; j++) {
      var norm = frequencyData[j] / 255;
      totalEnergy += norm * norm;
    }
    totalEnergy /= frequencyData.length; // average power across full spectrum

    // === STEP 3: Low-frequency energy ratio ===
    var epsilon = 0.0001;
    var lowFreqRatio = lowFreqEnergy / Math.max(totalEnergy, epsilon);

    // === STEP 4: Hysteresis — different thresholds for enter vs exit ===
    var effectiveThreshold = STATE.isSnoring
      ? STATE.snoreThresholdOff   // lower bar to stay in snoring state
      : STATE.snoreThresholdOn;   // higher bar to enter snoring state

    // === STEP 5: Classification ===
    var isSnoreFrame = (lowFreqRatio > effectiveThreshold) &&
                       (lowFreqEnergy > STATE.minVolume);

    if (isSnoreFrame) {
      STATE.sustainedFrames++;

      // Transition: enough consecutive frames to confirm snoring
      if (!STATE.isSnoring && STATE.sustainedFrames >= STATE.framesNeeded) {
        STATE.isSnoring = true;
        onSnoreStart();
      }
    } else {
      if (STATE.isSnoring) {
        // Immediate exit when snore ends (don't wait for sustained drop)
        STATE.isSnoring = false;
        STATE.sustainedFrames = 0;
        onSnoreEnd();
      } else {
        // Gradual decay during potential-snore period (tolerates brief dropouts)
        STATE.sustainedFrames = Math.max(0, STATE.sustainedFrames - 2);
      }
    }

    // Debug logging (uncomment during development)
    // console.log('lo=' + lowFreqEnergy.toFixed(4) +
    //             ' ratio=' + lowFreqRatio.toFixed(4) +
    //             ' thresh=' + effectiveThreshold.toFixed(2) +
    //             ' frames=' + STATE.sustainedFrames +
    //             ' snoring=' + STATE.isSnoring);
  }

  // =========================================================================
  // SNORE START / END HANDLERS
  // =========================================================================
  function onSnoreStart() {
    STATE.snoreCount++;
    var now = new Date();
    STATE.lastSnoreTime = now;

    // Update stats display
    DOM.snoreCount.textContent = STATE.snoreCount;
    DOM.lastSnoreTime.textContent = now.toLocaleTimeString();

    // Visual indicator
    DOM.snoreIndicator.textContent = '检测到鼾声！';
    DOM.snoreIndicator.className = 'snore-active';

    // Log
    addLogEntry('检测到鼾声', true);

    // Trigger vibration (respects cooldown internally)
    triggerVibration();
  }

  function onSnoreEnd() {
    DOM.snoreIndicator.textContent = '未检测到鼾声';
    DOM.snoreIndicator.className = 'snore-inactive';
  }

  // =========================================================================
  // VIBRATION — triggerVibration + flashScreenAlert fallback
  // =========================================================================
  function triggerVibration() {
    var now = Date.now();

    // Cooldown check
    if (now - STATE.lastVibrateTime < CONFIG.COOLDOWN_MS) {
      return; // still in cooldown period
    }

    if (navigator.vibrate) {
      navigator.vibrate(CONFIG.VIBRATE_PATTERN);
      STATE.lastVibrateTime = now;
      addLogEntry('已触发震动');
    } else {
      // Fallback for iOS Safari and desktop browsers
      flashScreenAlert();
      STATE.lastVibrateTime = now;
      addLogEntry('已触发视觉闪烁（震动不可用）');
    }
  }

  function flashScreenAlert() {
    // Simulate vibration visually by flashing the snore indicator background
    // in a pattern matching the vibration pattern
    var flashes = [
      { color: 'transparent', duration: 0 },
      { color: '#3d1111', duration: 200 },
      { color: 'transparent', duration: 300 },
      { color: '#3d1111', duration: 500 },
      { color: 'transparent', duration: 600 },
      { color: '#3d1111', duration: 800 },
    ];

    flashes.forEach(function (f) {
      setTimeout(function () {
        DOM.snoreIndicator.style.backgroundColor = f.color;
        if (f.color === '#3d1111') {
          DOM.snoreIndicator.style.borderColor = 'rgba(248, 81, 73, 0.8)';
        } else {
          DOM.snoreIndicator.style.borderColor = '';
        }
      }, f.duration);
    });
  }

  // =========================================================================
  // SPECTRUM VISUALIZATION — drawSpectrum (throttled to ~30fps)
  // =========================================================================
  var lastDrawTime = 0;

  function drawSpectrum(frequencyData) {
    var now = performance.now();
    if (now - lastDrawTime < CONFIG.CANVAS_DRAW_INTERVAL_MS) return;
    lastDrawTime = now;

    var ctx = DOM.canvasCtx;
    var width = DOM.canvas.width;
    var height = DOM.canvas.height;

    // Clear
    ctx.clearRect(0, 0, width, height);

    // Group bins into visual bars
    var numBars = CONFIG.CANVAS_BAR_COUNT;
    var binsPerBar = Math.floor(frequencyData.length / numBars);
    var barWidth = width / numBars;

    for (var i = 0; i < numBars; i++) {
      // Average the bins for this bar
      var sum = 0;
      for (var j = 0; j < binsPerBar; j++) {
        sum += frequencyData[i * binsPerBar + j];
      }
      var avg = sum / binsPerBar;

      var barHeight = (avg / 255) * height;
      var x = i * barWidth;
      var y = height - barHeight;

      // Is this bar in the snore frequency range?
      var centerBin = i * binsPerBar + binsPerBar / 2;
      var freqAtCenter = centerBin * STATE.freqPerBin;
      var isSnoreRange = (freqAtCenter >= CONFIG.SNORE_FREQ_MIN &&
                           freqAtCenter <= CONFIG.SNORE_FREQ_MAX);

      if (isSnoreRange) {
        // Amber gradient — brighter for higher amplitude
        var intensity = 0.4 + (avg / 255) * 0.6;
        ctx.fillStyle = 'rgba(210, 153, 29, ' + intensity.toFixed(2) + ')';
      } else if (avg > 128) {
        // Bright blue for loud non-snore frequencies
        ctx.fillStyle = 'rgba(88, 166, 255, 0.7)';
      } else {
        // Dim blue for quiet frequencies
        ctx.fillStyle = 'rgba(88, 166, 255, 0.25)';
      }

      ctx.fillRect(x, y, Math.max(barWidth - 1, 1), barHeight);
    }

    // Draw minimum volume threshold line
    var thresholdY = height - (STATE.minVolume * 255) * height / 255;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.12)';
    ctx.setLineDash([4, 8]);
    ctx.beginPath();
    ctx.moveTo(0, thresholdY);
    ctx.lineTo(width, thresholdY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Snore range labels
    ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.font = '10px ' + getComputedStyle(document.body).fontFamily;
    var x20Hz = (STATE.binLow / frequencyData.length) * width;
    var x300Hz = (STATE.binHigh / frequencyData.length) * width;
    ctx.fillText('20Hz', Math.max(2, x20Hz - 8), height - 4);
    ctx.fillText('300Hz', Math.min(width - 30, x300Hz), height - 4);
  }

  // =========================================================================
  // EVENT LOG — addLogEntry
  // =========================================================================
  function addLogEntry(message, isSnoreEvent) {
    // Remove placeholder if present
    var placeholder = DOM.snoreLog.querySelector('.log-placeholder');
    if (placeholder) placeholder.remove();

    // Create entry
    var entry = document.createElement('div');
    entry.className = isSnoreEvent ? 'log-entry snore-event' : 'log-entry';
    var time = new Date().toLocaleTimeString();
    entry.textContent = '[' + time + '] ' + message;

    // Prepend (newest first)
    DOM.snoreLog.insertBefore(entry, DOM.snoreLog.firstChild);

    // Limit to MAX_LOG_ENTRIES
    while (DOM.snoreLog.children.length > CONFIG.MAX_LOG_ENTRIES) {
      DOM.snoreLog.removeChild(DOM.snoreLog.lastChild);
    }
  }

  // =========================================================================
  // UI STATE — setUIState
  // =========================================================================
  function setUIState(state, message) {
    var indicator = DOM.statusIndicator;
    var statusDot = DOM.statusDot;

    // Remove all state classes
    indicator.classList.remove('status-idle', 'status-listening', 'status-error');

    switch (state) {
      case 'idle':
        indicator.classList.add('status-idle');
        DOM.statusText.textContent = '就绪';
        DOM.btnStart.disabled = false;
        DOM.btnStop.disabled = true;
        break;
      case 'listening':
        indicator.classList.add('status-listening');
        DOM.statusText.textContent = '监听中...';
        DOM.btnStart.disabled = true;
        DOM.btnStop.disabled = false;
        break;
      case 'error':
        indicator.classList.add('status-error');
        DOM.statusText.textContent = message || '错误';
        DOM.btnStart.disabled = false;
        DOM.btnStop.disabled = true;
        break;
    }
  }

  // =========================================================================
  // TAB VISIBILITY — onVisibilityChange
  // =========================================================================
  function onVisibilityChange() {
    if (document.hidden) {
      // Tab hidden — rAF naturally pauses; nothing to do
      console.log('[SnoreDetector] 标签页隐藏，分析暂停');
    } else {
      // Tab visible again
      if (STATE.isListening) {
        // Resume audio context if suspended
        if (STATE.audioCtx && STATE.audioCtx.state === 'suspended') {
          STATE.audioCtx.resume();
        }
        // Restart analysis loop if needed
        if (!STATE.animationFrameId) {
          STATE.lastFrameTime = performance.now();
          STATE.animationFrameId = requestAnimationFrame(analysisLoop);
        }
        console.log('[SnoreDetector] 标签页恢复，分析继续');
      }
    }
  }

  // =========================================================================
  // CLEANUP — Release all resources
  // =========================================================================
  function cleanup() {
    if (STATE.animationFrameId) {
      cancelAnimationFrame(STATE.animationFrameId);
      STATE.animationFrameId = null;
    }

    if (STATE.microphoneStream) {
      STATE.microphoneStream.getTracks().forEach(function (track) {
        track.stop();
      });
      STATE.microphoneStream = null;
    }

    if (STATE.audioCtx && STATE.audioCtx.state !== 'closed') {
      STATE.audioCtx.close();
      STATE.audioCtx = null;
      STATE.analyser = null;
    }

    STATE.isListening = false;
    STATE.isSnoring = false;
    STATE.sustainedFrames = 0;
  }

  // =========================================================================
  // BOOTSTRAP — DOMContentLoaded
  // =========================================================================
  document.addEventListener('DOMContentLoaded', function () {
    initDOM();
    initCanvas();
    var compatible = checkCompatibility();
    if (compatible) {
      bindEvents();
    }
  });

})();
