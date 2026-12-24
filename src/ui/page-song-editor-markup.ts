import { KEYBIND_GROUPS } from "../lib/keybinds";
import { keybindReference } from "./keybind-reference";

export function createSongEditor(): HTMLElement {
  const modal = document.createElement("div");
  modal.className = "fullscreen-modal song-editor-modal";
  modal.id = "song-editor-modal";
  modal.hidden = true;
  modal.innerHTML = `
    <div class="fullscreen-panel song-editor-panel" role="dialog" aria-modal="true" aria-labelledby="song-editor-title">
      <header class="fullscreen-head">
        <div class="fullscreen-head-text">
          <h2 id="song-editor-title">Audio &amp; lyrics</h2>
          <p class="settings-hint" id="song-editor-song"></p>
        </div>
        <div class="fullscreen-head-actions">
          <button class="pill" id="song-editor-undo" type="button" aria-label="Undo" title="Undo"><span class="btn-icon" data-icon="editor-undo"></span><span class="song-editor-control-label">Undo</span></button>
          <button class="pill" id="song-editor-redo" type="button" aria-label="Redo" title="Redo"><span class="btn-icon" data-icon="editor-redo"></span><span class="song-editor-control-label">Redo</span></button>
          <button class="pill pill-strong" id="song-editor-save" type="button">Save changes</button>
          <button class="pill icon-only" id="song-editor-close" type="button" aria-label="Close">
            <span class="btn-icon" data-icon="close"></span>
          </button>
        </div>
      </header>
      <p class="song-editor-error" id="song-editor-error" role="alert" hidden></p>
      <div class="song-editor-body">
        <section class="song-editor-card song-editor-timeline-panel" aria-label="Audio and lyrics timeline">
          <div class="song-editor-transport">
            <button class="pill pill-strong" id="song-editor-play" type="button" aria-label="Play"><span class="btn-icon" id="song-editor-play-icon" data-icon="play"></span><span class="song-editor-control-label" id="song-editor-play-label">Play</span></button>
            <span class="song-editor-clock"><span id="song-editor-position">00:00.000</span><span class="song-editor-clock-separator"> / </span><span id="song-editor-duration">00:00.000</span></span>
            <div class="song-editor-phone-controls">
              <button class="pill icon-only" id="song-editor-zoom-out" type="button" aria-label="Zoom out" title="Zoom out"><span class="btn-icon" data-icon="editor-zoom-out"></span></button>
              <button class="pill icon-only" id="song-editor-zoom-in" type="button" aria-label="Zoom in" title="Zoom in"><span class="btn-icon" data-icon="editor-zoom-in"></span></button>
              <button class="pill" id="song-editor-select-mode" type="button" aria-label="Select range" aria-pressed="false" title="Select range"><span class="btn-icon" data-icon="editor-range"></span><span class="song-editor-control-label">Select</span></button>
            </div>
            <button class="pill song-editor-view-control" id="song-editor-follow" type="button" aria-pressed="true" title="Follow the playhead"><span class="btn-icon" data-icon="editor-follow"></span>Follow</button>
            <button class="pill song-editor-view-control" id="song-editor-zoom-fit" type="button" title="Fit the whole song"><span class="btn-icon" data-icon="editor-fit"></span>Fit</button>
            <span class="song-editor-spacer"></span>
            <span class="settings-hint" id="song-editor-source"></span>
            <button class="pill" id="song-editor-import-audio" type="button"><span class="btn-icon" data-icon="import"></span>Import audio</button>
          </div>
          <div class="song-editor-viewport" id="song-editor-viewport" tabindex="0" aria-label="Timeline. Drag the waveform to select a cut.">
            <div class="song-editor-timeline-inner" id="song-editor-timeline-inner">
              <div class="song-editor-ruler" id="song-editor-ruler"></div>
              <div class="song-editor-wave-track" id="song-editor-wave-track">
                <canvas id="song-editor-wave" aria-hidden="true"></canvas>
                <span class="song-editor-wave-status" id="song-editor-wave-status"></span>
                <div class="song-editor-selection" id="song-editor-selection" hidden></div>
              </div>
              <div class="song-editor-lyric-track" id="song-editor-lyric-track" aria-label="Timed lyrics. Drag a marker to retime it."></div>
              <div class="song-editor-playhead" id="song-editor-playhead"></div>
            </div>
          </div>
        </section>
        <div class="song-editor-lower" id="song-editor-lower" data-tab="lyrics">
          <section class="song-editor-preview" aria-label="Player preview">
            <p class="settings-hint">Player preview</p>
            <div class="song-editor-preview-window" aria-hidden="true">
              <div class="song-editor-preview-lines" id="song-editor-preview-lines"></div>
            </div>
          </section>
          <section class="song-editor-cuts-panel" id="song-editor-cuts-panel" aria-labelledby="song-editor-cuts-title" tabindex="-1">
            <div class="song-editor-cuts-heading">
              <h3 id="song-editor-cuts-title">Cut audio</h3>
              <button class="pill song-editor-import-audio-phone" id="song-editor-import-audio-phone" type="button"><span class="btn-icon" data-icon="import"></span>Import audio</button>
            </div>
            <p class="settings-hint">Select a range above or enter its start and end.</p>
            <div class="song-editor-cut-mode" role="group" aria-label="What to cut">
              <button class="pill is-on" id="song-editor-cut-audio-only" type="button" aria-pressed="true">Audio only</button>
              <button class="pill" id="song-editor-cut-audio-lyrics" type="button" aria-pressed="false">Audio and lyrics</button>
            </div>
            <p class="settings-hint" id="song-editor-cut-mode-hint">Lyrics keep their times from the start.</p>
            <div class="song-editor-cut-inputs">
              <label>Start <input id="song-editor-cut-start" value="00:00.000" aria-label="Cut start time" /></label>
              <button class="pill" id="song-editor-mark-start" type="button"><span class="btn-icon" data-icon="editor-flag"></span>Set start</button>
              <label>End <input id="song-editor-cut-end" value="00:00.000" aria-label="Cut end time" /></label>
              <button class="pill" id="song-editor-mark-end" type="button"><span class="btn-icon" data-icon="editor-flag"></span>Set end</button>
              <button class="pill pill-strong" id="song-editor-add-cut" type="button"><span class="btn-icon" data-icon="editor-scissors"></span>Add cut</button>
              <button class="pill song-editor-clear-selection" id="song-editor-clear-selection" type="button" disabled>Clear range</button>
            </div>
            <div class="song-editor-cuts" id="song-editor-cuts"></div>
            <div class="song-editor-phone-source">
              <span class="settings-hint" id="song-editor-phone-source">Library audio</span>
            </div>
          </section>
          <section class="song-editor-card song-editor-lyrics-panel" id="song-editor-lyrics-panel" aria-labelledby="song-editor-lyrics-title" tabindex="-1">
            <div class="song-editor-lyrics-head">
              <div><h3 id="song-editor-lyrics-title">Lyrics</h3><p class="settings-hint">Edit text and times, or set a line to the playhead.</p></div>
              <div class="song-editor-lyric-actions">
                <button class="pill" id="song-editor-add-line" type="button" aria-label="Add line" title="Add line"><span class="btn-icon" data-icon="add"></span><span class="song-editor-action-label">Add line</span></button>
                <button class="pill" id="song-editor-sort-lines" type="button" aria-label="Sort by time" title="Sort timed lines by their timestamps"><span class="btn-icon" data-icon="editor-sort"></span><span class="song-editor-action-label">Sort by time</span></button>
                <button class="pill song-editor-timing-toggle" id="song-editor-timing-toggle" type="button" data-shift-from aria-haspopup="dialog" aria-expanded="false" aria-controls="song-editor-timing-controls"><span class="btn-icon" data-icon="editor-clock"></span>Timing</button>
                <button class="pill" id="song-editor-import-lyrics" type="button" aria-label="Import lyrics" title="Import lyrics"><span class="btn-icon" data-icon="import"></span><span class="song-editor-action-label">Import lyrics</span></button>
                <button class="pill" id="song-editor-remove-lyrics" type="button" aria-label="Remove lyrics" title="Remove all lyrics"><span class="btn-icon" data-icon="editor-trash"></span><span class="song-editor-action-label">Remove lyrics</span></button>
              </div>
            </div>
            <div class="song-editor-lines" id="song-editor-lines">
              <div class="song-editor-lines-content moving-highlight" id="song-editor-lines-content"></div>
            </div>
            <input id="song-editor-lyrics-file" type="file" accept=".lrc,.txt,text/plain" hidden />
          </section>
        </div>
        <nav class="song-editor-tabs" aria-label="Editor sections">
          <button id="song-editor-tab-lyrics" type="button" aria-controls="song-editor-lyrics-panel" aria-pressed="true">Lyrics</button>
          <button id="song-editor-tab-cuts" type="button" aria-controls="song-editor-cuts-panel" aria-pressed="false">Cut audio</button>
        </nav>
      </div>
      <div class="song-editor-timing-controls" id="song-editor-timing-controls" role="dialog" aria-label="Shift lyric timing" hidden>
        <div class="song-editor-shift-group">
          <span class="settings-hint">Shift all</span>
          <button class="pill" id="song-editor-shift-back" type="button" data-lyric-shift aria-label="Shift lyrics back 0.1 seconds">-0.1s</button>
          <button class="pill" id="song-editor-shift-forward" type="button" data-lyric-shift aria-label="Shift lyrics forward 0.1 seconds">+0.1s</button>
          <button class="pill" id="song-editor-shift-back-large" type="button" aria-label="Shift lyrics back 0.5 seconds">-0.5s</button>
          <button class="pill" id="song-editor-shift-forward-large" type="button" aria-label="Shift lyrics forward 0.5 seconds">+0.5s</button>
        </div>
        <div class="song-editor-shift-group">
          <span class="settings-hint">Shift from selected</span>
          <button class="pill" id="song-editor-shift-from-back" type="button" data-lyric-shift data-shift-from aria-label="Shift the selected and following lyrics back 0.1 seconds" disabled>-0.1s</button>
          <button class="pill" id="song-editor-shift-from-forward" type="button" data-lyric-shift data-shift-from aria-label="Shift the selected and following lyrics forward 0.1 seconds" disabled>+0.1s</button>
          <button class="pill" id="song-editor-shift-from-back-large" type="button" data-shift-from aria-label="Shift the selected and following lyrics back 0.5 seconds" disabled>-0.5s</button>
          <button class="pill" id="song-editor-shift-from-forward-large" type="button" data-shift-from aria-label="Shift the selected and following lyrics forward 0.5 seconds" disabled>+0.5s</button>
        </div>
      </div>
      <div class="song-editor-shortcuts-backdrop" id="song-editor-shortcuts-backdrop" hidden>
        <section class="song-editor-shortcuts" role="dialog" aria-modal="true" aria-labelledby="song-editor-shortcuts-title">
          <header class="song-editor-shortcuts-head">
            <h3 id="song-editor-shortcuts-title">Editor shortcuts</h3>
            <button class="pill icon-only" id="song-editor-shortcuts-close" type="button" aria-label="Close shortcuts">
              <span class="btn-icon" data-icon="close"></span>
            </button>
          </header>
          <div class="song-editor-shortcuts-content" id="song-editor-shortcuts-content" role="region" tabindex="0" aria-label="Editor shortcut list">
            ${keybindReference(KEYBIND_GROUPS.filter((group) => group.title.startsWith("Audio & lyrics editor")), true)}
          </div>
        </section>
      </div>
    </div>`;
  document.body.append(modal);
  return modal;
}
