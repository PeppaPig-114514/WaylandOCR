/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 * 截图 OCR —— 在 GNOME 原生截图 UI 上增加一个「提取文字」按钮。
 *
 * 为什么是扩展
 * ------------
 * GNOME 的截图工具（区域 / 窗口 / 整屏 / 录屏 / 显示指针）是 gnome-shell 自己的
 * `js/ui/screenshot.js`，不对外提供配置或插件点，D-Bus 也只放行两个白名单调用者
 * （源码里 `_senderChecker` 只允许 gsd-media-keys 和 portal）。
 * 想"在原生 UI 上加一个按钮"，官方唯一支持的途径就是 GNOME Shell 扩展：扩展和
 * gnome-shell 跑在同一个进程里，可以直接改它的 UI 对象树。
 *
 * 为什么这个做法比"另做一个截图工具"好
 * ------------------------------------
 * 我们自己再做一个覆盖层，就等于把原生那套（尤其是录屏）替换掉，用户会丢功能。
 * 挂在原生 UI 上则是纯增量。而且因为扩展本身就在 shell 进程内，取像素走的是 shell
 * 内部接口，不经过 xdg-desktop-portal，所以没有 portal 的授权对话框问题。
 *
 * 交互设计（按钮点下去到底发生什么）
 * ----------------------------------
 *   已经自己拖过框        → 直接识别那块区域
 *   还没拖过（只有默认框）→ 按钮变成「请框选…」，等用户拖一次，松手立刻识别
 *                          这就是"独立的框选"
 *   屏幕 / 窗口模式       → 直接识别整屏 / 该窗口
 *   正在等框选时再点一次  → 取消，回到「提取文字」
 *
 * 刻意**不**复用"打开时就有的那个默认选区"：原生 UI 一打开，`reset()` 就会在屏幕
 * 正中央塞一个约 1/4 屏大的默认框（screenshot.js:324-327），拿它直接做 OCR 几乎
 * 肯定不是用户想要的东西，所以必须先让用户自己框一次。
 *
 * 反馈为什么写在按钮文字上而不是发通知
 * ------------------------------------
 * 截图 UI 打开时处于模态抓取状态，`Main.notify` 弹不出来（要等 UI 关掉才出现）——
 * 上一版"点了没反应、退出后才蹦提示"就是这么来的。所以等待/失败这类**即时**反馈
 * 一律写在按钮标签上；`Main.notify` 只作为成功/失败的留档。
 *
 * 依赖的原生内部结构（GNOME 50 / screenshot.js，共 3142 行）
 * ----------------------------------------------------------
 *   export const ScreenshotUI                    行 1078
 *   this._typeButtonContainer                    行 1265  ← 装「区域/屏幕/窗口」三按钮
 *   IconLabelButton / screenshot-ui-type-button  行  53   ← 按钮的样式与内部结构
 *   UIAreaSelector.getGeometry()                 行 334   ← 选区 → [x,y,w,h]
 *   UIAreaSelector 信号 drag-started/drag-ended  行 254
 *   this._stageScreenshot                        行 1173  ← 冻结帧，取像素的来源
 *   ScreenshotUI._getSelectedGeometry()          行 1871
 *   Shell.Screenshot.composite_to_stream()       行 2416  ← 真正的取像素调用
 *
 * 有个坑记在这里：选区的坐标要用 UIAreaSelector.getGeometry()，**不是** `_result`
 * ——`_result` 属于另一个类 SelectArea（D-Bus SelectArea 那套），UIAreaSelector 上
 * 根本没这个字段。用错的话每点必失败，还会误报"请先框选"。
 *
 * 这些都是私有字段，GNOME 换版本时可能改名——这是所有扩展的通病。
 * 所以每一处访问都做了存在性判断：真改名了，按钮会给出提示而不是把 shell 弄崩。
 *
 * 取像素为什么不重新截屏
 * ----------------------
 * 原生 UI 打开时屏幕已经被拍成一张冻结帧画在 `_stageScreenshot` 上。这时候再截一次
 * 屏，拍到的是"带着遮罩和面板的画面"，不是用户想识别的内容。所以必须从冻结帧的
 * texture 上按选区裁剪——也就是照抄原生"保存截图"的取像素路径。
 *
 * 识别怎么跑
 * ----------
 * 把裁剪出的 PNG 落成临时文件，调 `bin/ocr` 走常驻服务（RapidOCR，本地，不联网），
 * 拿到文字塞进剪贴板，发通知，然后关掉 UI——和原生快门按钮点完就关的行为一致。
 * 用子进程而不是在扩展里直连 socket，是为了复用已经跑通的那套客户端（含守护进程
 * 自动拉起、错误信息），少一份要维护的协议实现。
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {ScreenshotUI, Tooltip} from 'resource:///org/gnome/shell/ui/screenshot.js';

// `communicate_utf8_async` 没有现成的 Promise 版本，直接 await 会报
//   "At least 3 arguments required, but only 2 passed"
// ——它要一个 callback，而 gnome-shell 并没有 promisify 它（只 promisify 了
// screenshot.js 里自己用的那几个）。这里自己补上；`_promisify` 是幂等的。
//
// 另一个坑：promisify 之后返回值是 [stdout, stderr] **两项**，不像
// `communicate_utf8_finish()` 那样开头还有个 success 布尔。写成
// `const [, stdout, stderr] = ...` 会把 stderr 当成 stdout——识别结果永远是空的，
// 而且错误信息全被吃掉，只看到"没识别到文字"。
Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

/** 挂在 UI 实例上的属性名，用来判断"是否已经加过"。 */
const BUTTON_PROP = '_prtscOcrButton';
const DRAG_ID_PROP = '_prtscOcrDragId';
const DRAGGED_PROP = '_prtscOcrDragged';

/** 图标：Yaru 里有（经 Yaru-blue-dark → Yaru-blue → Yaru 继承链解析得到）。 */
const ICON_NAME = 'insert-text-symbolic';
const LABEL_IDLE = 'Extract text';
const LABEL_ARMED = 'Drag to select…';
const LABEL_BUSY = 'Recognising…';

/**
 * Module-level translator.
 *
 * At module load time the gettext domain is not available yet — that happens when
 * the Extension instance is constructed (the base class calls initTranslations(),
 * see sharedInternals.js:59). So this starts as the identity function and is
 * swapped for the real gettext in enable(), and swapped back in disable().
 *
 * Consequence: strings must be passed through _() **at use time**, never at
 * module top level. That is why LABEL_* above hold msgids rather than text.
 */
let _ = (str) => str;

/** 提示信息在按钮上停留的秒数。 */
const HINT_SECONDS = 4;

/** bin/ocr 的退出码约定。 */
const OCR_EXIT_OK = 0;
const OCR_EXIT_NO_TEXT = 2;

/** GSettings key: put the button in the bottom row instead of next to Area/Screen/Window. */
const BOTTOM_ROW_KEY = 'button-in-bottom-row';

/** 宽或高小于这个像素数就算"没真框"，避免手抖点一下就拿几像素去识别。 */
const MIN_SELECTION = 8;

/**
 * 把原生选区挪到屏幕外时用的坐标。取这么远是为了让任何屏幕内坐标都落在它的
 * 把手半径和 10px 边距之外——`UIAreaSelector._computeCursorType()` 只会在
 * 这圈范围里返回缩放/移动光标，脱离这圈就是 CROSSHAIR。
 */
const OUT_OF_BOUNDS = -10000;

/**
 * 没有配置 OCR 路径时，按顺序找这几个位置，用第一个真的存在的。
 *
 * 项目目录名和仓库名不一致（仓库叫 WaylandOCR，而安装文档一路用的是
 * ~/PrtScOCR），所以两种都认：clone 下来没改名的人也能直接用。
 * 想固定的话在首选项里填死路径即可。
 */
const OCR_PATH_CANDIDATES = [
    ['PrtScOCR', 'bin', 'ocr'],
    ['WaylandOCR', 'bin', 'ocr'],
].map(parts => GLib.build_filenamev([GLib.get_home_dir(), ...parts]));

/** 保存原生 open()，disable 时原样还回去。模块级是为了防止重复包装。 */
let originalOpen = null;

function logInfo(msg) {
    // 用 shell 的全局 log()：console.debug 走 G_LOG_LEVEL_DEBUG，默认被过滤掉，
    // 排查问题时会以为扩展没加载。
    log(`[prtsc-ocr] ${msg}`);
}

/** 把异常压成能塞进按钮标签的短句。 */
function shortReason(e) {
    const msg = `${e.message ?? e}`;
    // 22 而不是 14：原文是按中文字宽定的，英文同样字符数信息量少得多
    return msg.length > 22 ? `${msg.slice(0, 22)}…` : msg;
}

/**
 * 造一个和原生「区域/屏幕/窗口」长得一样的按钮。
 *
 * 原生用的是模块内未导出的 IconLabelButton（竖排：图标 + 居中标签，外层样式类
 * `screenshot-ui-type-button`，内层 `icon-label-button-container`）。这里按同一个
 * 结构手工搭一遍，样式类一致 → 渲染结果一致，且不依赖那个未导出的类。
 */
function makeTypeButton(onClicked) {
    const button = new St.Button({
        style_class: 'screenshot-ui-type-button',
        x_expand: true,
        can_focus: true,
    });

    const box = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: 'icon-label-button-container',
    });
    button.set_child(box);

    box.add_child(new St.Icon({icon_name: ICON_NAME}));

    const label = new St.Label({
        text: _(LABEL_IDLE),
        x_align: Clutter.ActorAlign.CENTER,
    });
    box.add_child(label);
    button._prtscLabel = label;

    button.connect('clicked', onClicked);
    return button;
}

/**
 * Compact variant for the bottom row, styled like the native "Show Pointer"
 * button (St.Button + `screenshot-ui-show-pointer-button`, icon only).
 *
 * Optional layout (`button-in-bottom-row`) for people who prefer the top row
 * to stay exactly as GNOME ships it.
 *
 * The label stays hidden while idle and only appears for the armed / busy /
 * hint texts, so the feedback described above still reaches the user. A
 * native tooltip carries "Extract text" on hover.
 */
function makeBottomRowButton(onClicked) {
    const button = new St.Button({
        style_class: 'screenshot-ui-show-pointer-button',
        can_focus: true,
        style: 'margin-right: 6px;',
    });

    const box = new St.BoxLayout({style: 'spacing: 6px;'});
    button.set_child(box);

    box.add_child(new St.Icon({icon_name: ICON_NAME}));

    const label = new St.Label({
        text: _(LABEL_IDLE),
        y_align: Clutter.ActorAlign.CENTER,
        visible: false,
    });
    box.add_child(label);
    button._prtscLabel = label;
    button._prtscCompact = true;

    button.connect('clicked', onClicked);
    return button;
}

export default class PrtscOcrExtension extends Extension {
    enable() {
        this._busy = false;
        this._armed = false;
        this._hintId = 0;

        // Translations come from locale/<lang>/LC_MESSAGES/<gettext-domain>.mo,
        // compiled by bin/compile-locales. Never let a missing .mo break the UI:
        // _() falls back to the English source string.
        try {
            this.initTranslations();
            _ = (str) => {
                try {
                    return this.gettext(str);
                } catch {
                    return str;
                }
            };
        } catch (e) {
            logError(e, 'prtsc-ocr: gettext unavailable, keeping English strings');
        }

        // 首选项里的 OCR 程序路径。schema 缺失时（例如用软链接装进来但没编译
        // schema）不能连累整个扩展——退化成默认路径照常用。
        try {
            this._settings = this.getSettings();
        } catch (e) {
            logError(e, 'prtsc-ocr: settings schema unavailable, using the default OCR path');
            this._settings = null;
        }

        // Moving the button between rows takes effect immediately.
        this._positionChangedId = this._settings?.connect(
            `changed::${BOTTOM_ROW_KEY}`, () => this._rebuildButton()) ?? 0;

        // 包装 open()：每次 UI 打开都确保按钮在、并把状态复位。
        // 不能只包装 _init——Main.screenshotUI 这个单例在 shell 启动时就 new 好了
        // （main.js:260），那时 _init 早跑完了，扩展根本来不及插手。
        if (!originalOpen)
            originalOpen = ScreenshotUI.prototype.open;

        const ext = this;
        ScreenshotUI.prototype.open = async function (...args) {
            const result = await originalOpen.apply(this, args);
            try {
                ext._onUIOpened(this);
            } catch (e) {
                logError(e, 'prtsc-ocr: failed to prepare the button');
            }
            return result;
        };

        // 单例已经存在，立刻补一次（正常情况走的就是这条）。
        try {
            this._ensureButton(Main.screenshotUI);
        } catch (e) {
            logError(e, 'prtsc-ocr: failed to add the button');
        }

        logInfo('enabled');
    }

    disable() {
        if (originalOpen) {
            ScreenshotUI.prototype.open = originalOpen;
            originalOpen = null;
        }

        if (this._hintId) {
            GLib.source_remove(this._hintId);
            this._hintId = 0;
        }

        const ui = Main.screenshotUI;
        if (ui) {
            for (const id of ui[DRAG_ID_PROP] ?? []) {
                try {
                    ui._areaSelector?.disconnect(id);
                } catch {
                    // 界面已经销毁的情况，忽略
                }
            }
            delete ui[DRAG_ID_PROP];
            delete ui[DRAGGED_PROP];

            // 别把用户的原生界面留在"框被藏掉 / 被折叠到屏幕外"的状态里
            this._restoreNativeSelection(ui);
            this._setSelectionVisible(ui, true);

            const button = ui[BUTTON_PROP];
            if (button) {
                delete ui[BUTTON_PROP];
                button.destroy();
            }
        }

        if (this._positionChangedId) {
            this._settings?.disconnect(this._positionChangedId);
            this._positionChangedId = 0;
        }

        this._armed = false;
        this._busy = false;
        this._savedRect = null;
        this._settings = null;
        _ = (str) => str;
        logInfo('disabled');
    }

    // ---------------------------------------------------------------- 界面准备

    /** UI 每次打开：确保按钮在、状态复位。 */
    _onUIOpened(ui) {
        this._ensureButton(ui);

        this._armed = false;
        if (this._hintId) {
            GLib.source_remove(this._hintId);
            this._hintId = 0;
        }

        ui[DRAGGED_PROP] = false;

        // 上一次可能停在"等框选"状态、把框藏了并折叠了。外观直接还原；
        // 矩形不用管——原生关界面时会调 _areaSelector.reset()，发现坐标越界
        // 就会重新铺一个居中的默认选区，我们只要把记录丢掉，别拿旧坐标去覆盖它。
        this._savedRect = null;
        this._setSelectionVisible(ui, true);

        const button = ui[BUTTON_PROP];
        if (button) {
            this._setLabel(button, _(LABEL_IDLE));
            button.reactive = true;
        }
    }

    /** Whether the button belongs in the bottom row (preference; top row if unreadable). */
    _wantsBottomRow() {
        try {
            if (this._settings?.settings_schema.has_key(BOTTOM_ROW_KEY))
                return this._settings.get_boolean(BOTTOM_ROW_KEY);
        } catch (e) {
            logError(e, 'prtsc-ocr: failed to read the button position, using the top row');
        }
        return false;
    }

    /** The position preference changed: move the button now (or on the next open, if busy). */
    _rebuildButton() {
        try {
            this._ensureButton(Main.screenshotUI);
        } catch (e) {
            logError(e, 'prtsc-ocr: failed to move the button');
        }
    }

    /** Take the button off the UI, cancelling a pending "drag to select" first. */
    _removeButton(ui) {
        const button = ui[BUTTON_PROP];
        if (!button)
            return;

        if (this._armed) {
            this._armed = false;
            this._restoreNativeSelection(ui);
            this._setSelectionVisible(ui, true);
        }
        if (this._hintId) {
            GLib.source_remove(this._hintId);
            this._hintId = 0;
        }

        delete ui[BUTTON_PROP];
        button.destroy();
    }

    /**
     * 给某个 ScreenshotUI 实例挂上按钮；重复调用是安全的。
     * If the button sits in the other row than the preference asks for, it is
     * moved, except while a recognition is running (the next open moves it).
     */
    _ensureButton(ui) {
        if (!ui)
            return;

        // Keep the panel centred. `_panel` never sets x_expand, so Clutter derives
        // it from its children, and the Area/Screen/Window buttons are
        // x_expand: true. The derived value is only recomputed when the tree
        // changes (adding or removing a button, re-adding after a disable…); once
        // it flips to true, the panel's BinLayout parent fills it to the full
        // monitor width and it stays that way until the shell restarts.
        // Setting it explicitly stops the propagation and also repairs a panel
        // that is already stretched. It is left in place on disable: there is no
        // API to go back to "unset", and false is what the panel shows natively.
        if (ui._panel && !ui._panel.x_expand)
            ui._panel.x_expand = false;

        const existing = ui[BUTTON_PROP];
        if (existing) {
            if (Boolean(existing._prtscCompact) === this._wantsBottomRow() || this._busy)
                return;
            this._removeButton(ui);
        }

        const bottomRow = this._wantsBottomRow();
        const containerName = bottomRow ? '_showPointerButtonContainer' : '_typeButtonContainer';
        const container = ui[containerName];
        if (!container) {
            logInfo(`${containerName} not found, skipping (GNOME internals may have changed)`);
            return;
        }

        const onClicked = () => this._onButtonClicked(ui, button);
        const button = bottomRow ? makeBottomRowButton(onClicked) : makeTypeButton(onClicked);

        if (bottomRow) {
            // In front of "Show Pointer": both sit at the right end of the bottom row
            container.insert_child_at_index(button, 0);

            const tooltip = new Tooltip(button, {
                text: _(LABEL_IDLE),
                style_class: 'screenshot-ui-tooltip',
                visible: false,
            });
            ui.add_child(tooltip);
            button.connect('destroy', () => tooltip.destroy());
        } else {
            container.add_child(button);
        }
        ui[BUTTON_PROP] = button;

        this._hookAreaSelector(ui);

        logInfo('button added to the native screenshot toolbar');
    }

    /**
     * 盯住原生选区：
     *   drag-started → 把选区外观放出来（拖动时必须有实时反馈）
     *   drag-ended   → 记下"用户确实自己拖过框"；若正在等框选且框得够大，就直接识别
     *
     * `drag-ended` 是在 `stopDrag()` 里发的（screenshot.js:443），而坐标在
     * `_onMotion` 过程中就已更新，所以信号到达时 getGeometry() 拿到的就是最终选区。
     */
    _hookAreaSelector(ui) {
        const selector = ui._areaSelector;
        if (!selector || ui[DRAG_ID_PROP])
            return;

        const ids = [];

        ids.push(selector.connect('drag-started', () => {
            this._setSelectionVisible(ui, true);
        }));

        ids.push(selector.connect('drag-ended', () => {
            ui[DRAGGED_PROP] = true;

            const button = ui[BUTTON_PROP];
            if (!button || !this._armed || this._busy)
                return;

            // 只是点了一下、没真拖开：别拿几像素的框去识别，继续等他框。
            // 重新折叠一次，光标才会退回干净的十字（这时 _savedRect 已经记着
            // 最初那个矩形，所以不会被这个几像素的框覆盖掉）。
            if (!this._selectionRect(ui)) {
                this._setSelectionVisible(ui, false);
                this._collapseNativeSelection(ui);
                return;
            }

            // 框有效了，新矩形就是他要的——旧矩形作废，免得之后取消时弹回原位
            this._savedRect = null;
            this._runOcr(ui, button);
        }));

        ui[DRAG_ID_PROP] = ids;
    }

    /**
     * 显示 / 隐藏选区外观：那个"框"（四角把手 + 边框）和四周的压暗遮罩。
     *
     * 原生代码从不碰这几个 actor 的可见性（整个 UIAreaSelector 里没有一处
     * show()/hide()），所以这里藏了就会一直藏着，得自己负责还原。
     * 藏的时候连遮罩一起藏：只藏边框的话，中间那块亮的矩形还是个"框"。
     */
    _setSelectionVisible(ui, visible) {
        const selector = ui._areaSelector;
        if (!selector)
            return;

        const actors = [
            selector._areaIndicator,
            selector._topLeftHandle,
            selector._topRightHandle,
            selector._bottomLeftHandle,
            selector._bottomRightHandle,
        ];

        for (const actor of actors) {
            if (!actor)
                continue;
            if (visible)
                actor.show();
            else
                actor.hide();
        }
    }

    /**
     * 把原生选区"折叠"掉——真正的独立框选靠这一步，不是靠 hide()。
     *
     * 只 hide() 是没用的：`UIAreaSelector` 是个全屏控件，它的 `_computeCursorType(x, y)`
     * 完全按 `getGeometry()` 那块矩形的坐标算光标（四个角用 `_handleSize/2` 的半径，
     * 四条边用 10px 的阈值），跟把手 actor 可不可见毫无关系。所以那个看不见的默认选区，
     * 它的四条边四个角**照样在改光标**，`_onPress` 还会把它判成"移动/缩放已有选区"——
     * 用户想画个新框，光标却莫名其妙变成缩放箭头，甚至变成在挪那个看不见的框。
     *
     * 原始矩形记在 `this._savedRect` 里，取消时好还原。
     * 界面关闭时原生会调 `_areaSelector.reset()`，而 reset() 发现坐标越界就会重新
     * 铺一个居中的默认选区，所以折叠状态不会漏到下一次打开。
     */
    _collapseNativeSelection(ui) {
        const selector = ui._areaSelector;
        if (!selector)
            return;

        // 只在第一次折叠时记：反复折叠不会把屏幕外的坐标存进去
        if (!this._savedRect) {
            const [x, y, w, h] = selector.getGeometry();
            if (Number.isFinite(x) && Number.isFinite(y))
                this._savedRect = [x, y, w, h];
        }

        this._setSelectorGeometry(selector, OUT_OF_BOUNDS, OUT_OF_BOUNDS, 1, 1);
    }

    /** 把折叠掉的原生选区还原回原来的位置（取消"请框选…"时用）。 */
    _restoreNativeSelection(ui) {
        const selector = ui._areaSelector;
        const rect = this._savedRect;
        this._savedRect = null;

        if (!selector || !rect)
            return;

        this._setSelectorGeometry(selector, ...rect);
    }

    /**
     * 直接写 `UIAreaSelector` 的私有坐标。它没有公开的 setter，只有 `reset()`
     * （而 reset() 只会铺默认框，没法指定位置）。
     */
    _setSelectorGeometry(selector, x, y, w, h) {
        if (![x, y, w, h].every(Number.isFinite))
            return;

        selector._startX = x;
        selector._startY = y;
        selector._lastX = x + w - 1;
        selector._lastY = y + h - 1;

        // 同步把手 / 遮罩的位置。光标判定只看上面四个字段，这一步是为了让
        // actor 的位置和坐标一致，免得之后 show() 出来时停在旧地方。
        selector._updateSelectionRect?.();
    }

    /** 当前选区 [x,y,w,h]；没框、或框得比 MIN_SELECTION 还小时返回 null。 */
    _selectionRect(ui) {
        const selector = ui._areaSelector;
        if (!selector)
            return null;

        const [x, y, w, h] = selector.getGeometry();
        if (!Number.isFinite(x) || !Number.isFinite(y) ||
            w < MIN_SELECTION || h < MIN_SELECTION)
            return null;

        return [x, y, w, h];
    }

    // -------------------------------------------------------------------- 交互

    _onButtonClicked(ui, button) {
        if (this._busy)
            return;

        // 正在等框选，再点一次 = 取消
        if (this._armed) {
            this._armed = false;
            this._restoreNativeSelection(ui);
            this._setSelectionVisible(ui, true);
            this._setLabel(button, _(LABEL_IDLE));
            return;
        }

        // 选择模式且用户还没自己框过：进入"等你框选"状态。
        // 藏掉打开时那个默认框的**外观**，再把它的**矩形**折叠到屏幕外——
        // 后者才是关键：只藏外观的话，那个看不见的框照样在改光标、
        // 照样会被 _onPress 当成"移动/缩放已有选区"。折叠之后光标恒为十字，
        // 按下必然走"开新选区"，拖动时 drag-started 再把外观放回来做实时反馈。
        if (ui._selectionButton?.checked && !ui[DRAGGED_PROP]) {
            this._armed = true;
            this._setSelectionVisible(ui, false);
            this._collapseNativeSelection(ui);
            this._setLabel(button, _(LABEL_ARMED));
            return;
        }

        this._runOcr(ui, button);
    }

    /** 完整流程：取像素 → 识别 → 剪贴板 → 通知 → 关界面。异常自己吞掉。 */
    async _runOcr(ui, button) {
        if (this._busy)
            return;

        this._busy = true;
        this._armed = false;
        button.reactive = false;

        // 之前的临时提示要撤掉，否则它的定时器会把"识别中…"冲掉
        if (this._hintId) {
            GLib.source_remove(this._hintId);
            this._hintId = 0;
        }

        this._setLabel(button, _(LABEL_BUSY));

        try {
            const bytes = await this._grabSelection(ui);
            if (!bytes) {
                this._hint(button, _('Nothing selected yet'));
                return;
            }

            const text = await this._ocrBytes(bytes);
            if (!text) {
                this._hint(button, _('No text found'));
                return;
            }

            const chars = [...text].length;
            const preview = chars > 60 ? `${[...text].slice(0, 60).join('')}…` : text;

            // 剪贴板立刻写——这是主路径，用户切过去粘贴时必须已经就绪。
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);

            // 但通知要等界面关掉之后再发：模态 grab 期间 Main.notify 根本显示不出来，
            // 原来在 grab 里发等于白弹。原生 close() 是先 _grabHelper.ungrab()、
            // 再在收尾时 emit('closed')（screenshot.js:1716），所以挂 'closed' 正好。
            this._afterClose(ui, () => {
                try {
                    const body = _('Copied {count} characters: {text}')
                        .replace('{count}', chars)
                        .replace('{text}', preview);
                    this._notify(_('Extract text'), body);
                } catch (e) {
                    logError(e, 'prtsc-ocr: failed to notify after close');
                }
            });

            // 和原生快门按钮一致：干完活就关掉
            ui.close();
        } catch (e) {
            logError(e, 'prtsc-ocr');
            this._hint(button, shortReason(e));
            this._notify(_('Extract text failed'), `${e.message ?? e}`);
        } finally {
            this._busy = false;
            button.reactive = true;
            // 没有留下临时提示才复位；有提示的话让 _hint 的定时器负责复位
            if (this._hintId === 0)
                this._setLabel(button, _(LABEL_IDLE));
        }
    }

    /**
     * 等截图界面真正关掉（模态 grab 已释放）再执行 action。
     *
     * 'closed' 是原生 ScreenshotUI 的信号（signals 定义在 screenshot.js:1087，
     * 收尾处 emit，见 1716）。万一它不来（例如界面已经被别的路径关掉了），用一条
     * 兜底定时器保证 action 照样执行，而且只执行一次。
     */
    _afterClose(ui, action) {
        let done = false;
        let closedId = 0;
        let fallbackId = 0;

        const run = () => {
            if (done)
                return;
            done = true;

            if (closedId) {
                try {
                    ui.disconnect(closedId);
                } catch {
                    // 已经断开了，忽略
                }
                closedId = 0;
            }
            if (fallbackId) {
                GLib.source_remove(fallbackId);
                fallbackId = 0;
            }

            action();
        };

        closedId = ui.connect('closed', run);
        fallbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 500, () => {
            fallbackId = 0;
            run();
            return GLib.SOURCE_REMOVE;
        });
    }

    _setLabel(button, text) {
        const label = button?._prtscLabel;
        if (!label)
            return;
        if (label.text !== text)
            label.text = text;
        // The compact button is icon-only while idle (its tooltip says "Extract text")
        if (button._prtscCompact)
            label.visible = text !== _(LABEL_IDLE);
    }

    /** 在按钮上显示一条临时提示（UI 打开时通知弹不出来，只能写这里）。 */
    _hint(button, text) {
        this._setLabel(button, text);

        if (this._hintId)
            GLib.source_remove(this._hintId);

        this._hintId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, HINT_SECONDS, () => {
                this._hintId = 0;
                this._setLabel(button, _(LABEL_IDLE));
                return GLib.SOURCE_REMOVE;
            });
    }

    _notify(title, body) {
        Main.notify(title, body);
    }

    // ------------------------------------------------------------------ 取像素

    /**
     * 从冻结帧里裁出选区像素，返回 PNG 字节。
     *
     * 返回 null 专指"用户还没框选"。抓屏本身出问题一律抛异常，这样按钮上的提示
     * 能说清到底是哪种情况。
     */
    async _grabSelection(ui) {
        let texture = null;
        let geometry = null;
        let scale = 1;

        if (ui._windowButton?.checked) {
            // 窗口模式：拿被选中窗口的 texture，整窗，不做裁剪
            const win = ui._windowSelectors
                ?.flatMap(selector => selector.windows())
                .find(w => w.checked);
            const content = win?.windowContent;
            if (!content)
                throw new Error(_('No window selected, or its contents are unavailable'));
            texture = content.get_texture();
            scale = win.bufferScale ?? 1;
            geometry = null;
        } else {
            const content = ui._stageScreenshot?.get_content();
            if (!content)
                throw new Error(_('Could not grab the frozen screen frame'));
            texture = content.get_texture();
            scale = ui._scale ?? 1;

            if (ui._selectionButton?.checked) {
                // 用 UIAreaSelector.getGeometry()（[x,y,w,h]）。
                // 别去找 _result —— 那是另一个类 SelectArea 的字段。
                const rect = this._selectionRect(ui);
                if (!rect)
                    return null;
                geometry = rect.map(v => v * scale);
            } else {
                // 整屏模式
                geometry = ui._getSelectedGeometry(true);
            }
        }

        if (!texture)
            throw new Error(_('The captured frame is empty'));

        const stream = Gio.MemoryOutputStream.new_resizable();
        const [x, y, w, h] = geometry ?? [0, 0, -1, -1];
        // 光标传 null：一个箭头压在字上会直接影响识别
        await Shell.Screenshot.composite_to_stream(
            texture, x, y, w, h, scale, null, 0, 0, 1, stream);
        stream.close(null);
        return stream.steal_as_bytes();
    }

    /**
     * 当前该用哪个 OCR 程序。
     *
     * 首选项里留空就用项目默认路径；读设置出错也回退到默认值——
     * 绝不能因为读不到一个设置就让整个扩展失效。
     */
    _resolveOcrBin() {
        try {
            const custom = this._settings?.get_string('ocr-command')?.trim();
            if (custom)
                return custom;
        } catch (e) {
            logError(e, 'prtsc-ocr: failed to read ocr-command, using the default path');
        }

        for (const candidate of OCR_PATH_CANDIDATES) {
            if (GLib.file_test(candidate, GLib.FileTest.IS_EXECUTABLE))
                return candidate;
        }

        // 一个都不存在就报第一个，让错误信息指向文档里写的那个位置
        return OCR_PATH_CANDIDATES[0];
    }

    /** 把 PNG 字节交给常驻 OCR 服务，返回识别出的文字。 */
    async _ocrBytes(bytes) {
        const ocrBin = this._resolveOcrBin();

        if (!GLib.file_test(ocrBin, GLib.FileTest.IS_EXECUTABLE))
            throw new Error(`${_('OCR program not found')}: ${ocrBin}`);

        const [tmpFile] = Gio.File.new_tmp('prtsc-ocr-ext-XXXXXX.png');
        const path = tmpFile.get_path();

        try {
            GLib.file_set_contents(path, bytes.get_data());

            const proc = Gio.Subprocess.new(
                [ocrBin, '--quiet', path],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);

            // [stdout, stderr] —— 两项，没有 success 布尔（见文件开头说明）
            const [stdout, stderr] = await proc.communicate_utf8_async(null, null);

            const status = proc.get_exit_status();

            // bin/ocr 的退出码约定（见 README §3）：
            //   0 成功 / 1 失败 / 2 图没问题但没识别到文字 / 3 服务不可用
            // 2 不是错误，是"这块地方没字"，返回空串让调用方提示"没识别到文字"。
            if (status === OCR_EXIT_NO_TEXT)
                return '';

            if (status !== OCR_EXIT_OK) {
                const lastLine = (stderr ?? '')
                    .trim().split('\n').filter(Boolean).pop();
                throw new Error(lastLine || `${_('OCR exited with status')} ${status}`);
            }
            return (stdout ?? '').trim();
        } finally {
            try {
                tmpFile.delete(null);
            } catch {
                // 临时文件删不掉不影响结果
            }
        }
    }
}
