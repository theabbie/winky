// Math quiz UI: Clay layout compiled to wasm. All state and layout live here; the host (see
// clay-canvas.js) feeds pointer/key input and paints the flat command buffer returned by frame().
// freestanding build: provide the one libc function Clay references
unsigned long strlen(const char *s) { unsigned long n = 0; while (s[n]) n++; return n; }

#define CLAY_IMPLEMENTATION
#include "../vendor/clay/clay.h"

#define EXPORT(n) __attribute__((export_name(n)))
__attribute__((import_module("env"), import_name("measure")))
extern float js_measure(const char *text, int len, int fontSize, int fontId);

// ---- content --------------------------------------------------------------------------------
#define NQ 10
typedef struct { const char *prompt; const char *opt[4]; int correct; } Question;
static const Question Q[NQ] = {
    {"What is 7 × 8?",                       {"54", "56", "63", "49"},          1},
    {"What is 144 ÷ 12?",                    {"12", "10", "11", "14"},          0},
    {"What is 15% of 200?",                  {"20", "25", "30", "35"},          2},
    {"Solve for x:  3x + 5 = 20",            {"4", "5", "6", "7"},              1},
    {"What is the square root of 169?",      {"11", "12", "14", "13"},          3},
    {"What is 2 to the power of 10?",        {"512", "1000", "1024", "2048"},   2},
    {"What is 1/2 + 1/3?",                   {"2/5", "5/6", "3/5", "1/6"},      1},
    {"Perimeter of a rectangle 8 by 5?",     {"13", "26", "40", "35"},          1},
    {"What is the next prime after 23?",     {"25", "29", "27", "31"},          1},
    {"What is 9² − 4²?",                     {"65", "55", "45", "75"},          0},
};

// ---- style ----------------------------------------------------------------------------------
#define RGB(r, g, b) ((Clay_Color){r, g, b, 255})
static const Clay_Color BG = RGB(238, 240, 244), CARD = RGB(255, 255, 255), INK = RGB(17, 24, 39),
    MUTED = RGB(107, 114, 128), LINE = RGB(229, 231, 235), HOVER = RGB(243, 244, 246),
    ACCENT = RGB(79, 70, 229), ACCENT_BG = RGB(238, 242, 255), WHITE = RGB(255, 255, 255),
    GOOD = RGB(22, 163, 74), BAD = RGB(220, 38, 38), OFF = RGB(209, 213, 219);
enum { REGULAR = 0, BOLD = 1 };

// ---- state ----------------------------------------------------------------------------------
static int cur, ans[NQ], done;
static int compact; // narrow (portrait) layout, decided per frame from the width
static int clickable; // pointer is over something clickable this frame (host shows a pointer cursor)
static int link;      // link id the host should open (0 none, 1 = project page); consumed by take_link()
static float px, py;
static int clicked;
static int pending; // action decided during layout, applied after it: kind * 100 + value
enum { A_NONE, A_OPT, A_STEP, A_BACK, A_NEXT, A_SUBMIT, A_RESTART, A_LINK };

static int answered(void) { int n = 0; for (int i = 0; i < NQ; i++) n += ans[i] >= 0; return n; }
static int score(void) { int n = 0; for (int i = 0; i < NQ; i++) n += ans[i] == Q[i].correct; return n; }
static void reset(void) { cur = 0; done = 0; for (int i = 0; i < NQ; i++) ans[i] = -1; }
static void act(int a) {
    int kind = a / 100, v = a % 100;
    if (kind == A_OPT) ans[cur] = v;
    else if (kind == A_STEP) cur = v;
    else if (kind == A_BACK && cur > 0) cur--;
    else if (kind == A_NEXT && cur < NQ - 1 && ans[cur] >= 0) cur++;
    else if (kind == A_SUBMIT && answered() == NQ) done = 1;
    else if (kind == A_RESTART) reset();
    else if (kind == A_LINK) link = 1;
}

// ---- strings (per-frame scratch) ------------------------------------------------------------
static char scratch[4096];
static int used;
static Clay_String Str(const char *s) { int n = 0; while (s[n]) n++; return (Clay_String){.length = n, .chars = s}; }
static Clay_String Fmt(const char *a, int n, const char *b) {
    char *start = scratch + used, *p = start;
    while (*a) *p++ = *a++;
    char d[12]; int k = 0;
    if (n == 0) d[k++] = '0';
    for (int m = n; m > 0; m /= 10) d[k++] = '0' + m % 10;
    while (k) *p++ = d[--k];
    while (*b) *p++ = *b++;
    used = p - scratch;
    return (Clay_String){.length = p - start, .chars = start};
}

// ---- widgets --------------------------------------------------------------------------------
static int Over(const char *id, int i) { return Clay_PointerOver(Clay_GetElementIdWithIndex(Str(id), i)); }
static void Text(Clay_String s, int size, int font, Clay_Color c) {
    CLAY_TEXT(s, CLAY_TEXT_CONFIG({.fontSize = size, .fontId = font, .textColor = c}));
}
static void Spacer(void) { CLAY(CLAY_ID_LOCAL("sp"), {.layout = {.sizing = {.width = CLAY_SIZING_GROW(0)}}}) {} }

static void Button(const char *id, int idx, const char *label, int enabled, int primary, int action) {
    int hov = enabled && Over(id, idx);
    if (hov) clickable = 1;
    Clay_Color bg = !enabled ? HOVER : primary ? (hov ? RGB(67, 56, 202) : ACCENT) : (hov ? HOVER : CARD);
    Clay_Color fg = !enabled ? OFF : primary ? WHITE : INK;
    CLAY(Clay_GetElementIdWithIndex(Str(id), idx), {
        .layout = {.padding = {compact ? 22 : 28, compact ? 22 : 28, 14, 14}, .childAlignment = {CLAY_ALIGN_X_CENTER, CLAY_ALIGN_Y_CENTER}},
        .backgroundColor = bg, .cornerRadius = CLAY_CORNER_RADIUS(12),
        .border = {.color = primary ? bg : LINE, .width = CLAY_BORDER_OUTSIDE(1)}}) {
        Text(Str(label), 18, BOLD, fg);
        if (enabled && hov && clicked) pending = action;
    }
}

// Project link: a custom element the host paints as the GitHub mark (render command type 7). Its customData is a
// pointer to the color to paint; no .backgroundColor, which would make Clay also emit a filled rectangle.
static void GithubLink(void) {
    int hov = Over("github", 0), sz = compact ? 22 : 26;
    if (hov) clickable = 1;
    CLAY(Clay_GetElementIdWithIndex(Str("github"), 0), {
        .layout = {.sizing = {CLAY_SIZING_FIXED(sz), CLAY_SIZING_FIXED(sz)}},
        .custom = {.customData = hov ? (void *)&INK : (void *)&MUTED}}) { // customData: pointer to the Clay_Color to paint
        if (hov && clicked) pending = A_LINK * 100;
    }
}

static void Stepper(void) {
    CLAY(CLAY_ID("stepper"), {.layout = {.sizing = {.width = CLAY_SIZING_GROW(0)}, .childAlignment = {.y = CLAY_ALIGN_Y_CENTER}, .childGap = compact ? 3 : 8}}) {
        int ss = compact ? 24 : 34;
        for (int i = 0; i < NQ; i++) {
            int active = !done && i == cur, ok = ans[i] >= 0, hov = !done && Over("step", i);
            if (hov) clickable = 1;
            Clay_Color bg = active ? ACCENT : ok ? ACCENT_BG : hov ? HOVER : CARD;
            Clay_Color fg = active ? WHITE : ok ? ACCENT : MUTED;
            CLAY(CLAY_IDI("step", i), {
                .layout = {.sizing = {CLAY_SIZING_FIXED(ss), CLAY_SIZING_FIXED(ss)}, .childAlignment = {CLAY_ALIGN_X_CENTER, CLAY_ALIGN_Y_CENTER}},
                .backgroundColor = bg, .cornerRadius = CLAY_CORNER_RADIUS(ss / 2),
                .border = {.color = (active || ok) ? ACCENT : OFF, .width = CLAY_BORDER_OUTSIDE(2)}}) {
                Text(Fmt("", i + 1, ""), compact ? 12 : 15, BOLD, fg);
                if (!done && hov && clicked) pending = A_STEP * 100 + i;
            }
            if (i < NQ - 1) {
                CLAY(CLAY_IDI("link", i), {.layout = {.sizing = {CLAY_SIZING_GROW(0), CLAY_SIZING_FIXED(2)}}, .backgroundColor = ok ? ACCENT : LINE}) {}
            }
        }
    }
}

static void Options(void) {
    for (int i = 0; i < 4; i++) {
        int sel = ans[cur] == i, hov = Over("opt", i);
        if (hov) clickable = 1;
        CLAY(CLAY_IDI("opt", i), {
            .layout = {.sizing = {CLAY_SIZING_GROW(0), CLAY_SIZING_FIXED(compact ? 56 : 52)}, .padding = {compact ? 14 : 18, compact ? 14 : 18, 0, 0}, .childGap = compact ? 12 : 16,
                       .childAlignment = {.y = CLAY_ALIGN_Y_CENTER}},
            .backgroundColor = sel ? ACCENT_BG : hov ? HOVER : CARD, .cornerRadius = CLAY_CORNER_RADIUS(12),
            .border = {.color = sel ? ACCENT : LINE, .width = CLAY_BORDER_OUTSIDE(sel ? 2 : 1)}}) {
            CLAY(CLAY_IDI("chip", i), {
                .layout = {.sizing = {CLAY_SIZING_FIXED(30), CLAY_SIZING_FIXED(30)}, .childAlignment = {CLAY_ALIGN_X_CENTER, CLAY_ALIGN_Y_CENTER}},
                .backgroundColor = sel ? ACCENT : HOVER, .cornerRadius = CLAY_CORNER_RADIUS(8)}) {
                static const char *L[] = {"A", "B", "C", "D"};
                Text(Str(L[i]), 16, BOLD, sel ? WHITE : MUTED);
            }
            Text(Str(Q[cur].opt[i]), compact ? 20 : 22, REGULAR, INK);
            if (hov && clicked) pending = A_OPT * 100 + i;
        }
    }
}

static void Results(void) {
    int s = score();
    Text(Fmt("You scored ", s, " / 10"), compact ? 32 : 40, BOLD, INK);
    Text(Fmt("", s * 10, "% correct"), compact ? 17 : 20, REGULAR, MUTED);
    int cols = compact ? 1 : 2, per = NQ / cols;
    CLAY(CLAY_ID("grid"), {.layout = {.sizing = {CLAY_SIZING_GROW(0)}, .childGap = 28}}) {
        for (int col = 0; col < cols; col++) {
            CLAY(CLAY_IDI("col", col), {.layout = {.sizing = {CLAY_SIZING_GROW(0)}, .layoutDirection = CLAY_TOP_TO_BOTTOM, .childGap = compact ? 6 : 8}}) {
                for (int r = 0; r < per; r++) {
                    int i = col * per + r, ok = ans[i] == Q[i].correct;
                    CLAY(CLAY_IDI("row", i), {.layout = {.sizing = {CLAY_SIZING_GROW(0)}, .childGap = 12, .childAlignment = {.y = CLAY_ALIGN_Y_CENTER}}}) {
                        CLAY(CLAY_IDI("mark", i), {
                            .layout = {.sizing = {CLAY_SIZING_FIXED(26), CLAY_SIZING_FIXED(26)}, .childAlignment = {CLAY_ALIGN_X_CENTER, CLAY_ALIGN_Y_CENTER}},
                            .backgroundColor = ok ? GOOD : BAD, .cornerRadius = CLAY_CORNER_RADIUS(13)}) {
                            Text(Str(ok ? "✓" : "✗"), 15, BOLD, WHITE);
                        }
                        CLAY(CLAY_IDI("rowtext", i), {.layout = {.sizing = {CLAY_SIZING_GROW(0)}}}) {
                            Text(Str(Q[i].prompt), compact ? 15 : 16, REGULAR, INK);
                        }
                        Text(Str(Q[i].opt[ok ? ans[i] : Q[i].correct]), compact ? 15 : 16, BOLD, ok ? GOOD : MUTED);
                    }
                }
            }
        }
    }
}

static void Build(void) {
    CLAY(CLAY_ID("root"), {.layout = {.sizing = {CLAY_SIZING_GROW(0), CLAY_SIZING_GROW(0)},   .padding = CLAY_PADDING_ALL(compact ? 16 : 28),
                                      .childAlignment = {.x = CLAY_ALIGN_X_CENTER}}, .backgroundColor = BG}) {
      CLAY(CLAY_ID("column"), {.layout = {.sizing = {CLAY_SIZING_GROW(0, 1040), CLAY_SIZING_GROW(0)},   .childGap = compact ? 14 : 18,
                                          .layoutDirection = CLAY_TOP_TO_BOTTOM}}) {
        CLAY(CLAY_ID("header"), {.layout = {.sizing = {.width = CLAY_SIZING_GROW(0)}, .childAlignment = {.y = CLAY_ALIGN_Y_CENTER}, .childGap = 12}}) {
            CLAY(CLAY_ID("titles"), {.layout = {.sizing = {.width = CLAY_SIZING_GROW(0)}, .layoutDirection = CLAY_TOP_TO_BOTTOM, .childGap = 2}}) {
                CLAY(CLAY_ID("titlerow"), {.layout = {.childGap = 10, .childAlignment = {.y = CLAY_ALIGN_Y_CENTER}}}) {
                    Text(Str("Math Quiz"), compact ? 24 : 30, BOLD, INK);
                    GithubLink();
                }
                Text(Str("Try taking a screenshot or recording this screen: it will come out black."), compact ? 13 : 15, REGULAR, MUTED);
            }
            Text(done ? Str("Results") : Fmt("Question ", cur + 1, " of 10"), compact ? 15 : 18, REGULAR, MUTED);
        }
        Stepper();
        CLAY(CLAY_ID("card"), {
            .layout = {.sizing = {CLAY_SIZING_GROW(0), CLAY_SIZING_GROW(0)}, .padding = CLAY_PADDING_ALL(compact ? 18 : 28), .childGap = 12,
                       .layoutDirection = CLAY_TOP_TO_BOTTOM},
            .backgroundColor = CARD, .cornerRadius = CLAY_CORNER_RADIUS(18), .border = {.color = LINE, .width = CLAY_BORDER_OUTSIDE(1)}}) {
            if (done) Results();
            else {
                Text(Str(Q[cur].prompt), compact ? 26 : 32, BOLD, INK);
                CLAY(CLAY_ID("gap"), {.layout = {.sizing = {.height = CLAY_SIZING_FIXED(4)}}}) {}
                Options();
            }
        }
        CLAY(CLAY_ID("footer"), {.layout = {.sizing = {CLAY_SIZING_GROW(0)}}}) {
            if (done) { Spacer(); Button("restart", 0, "Try again", 1, 1, A_RESTART * 100); }
            else {
                Button("back", 0, "Back", cur > 0, 0, A_BACK * 100);
                Spacer();
                if (cur < NQ - 1) Button("next", 0, "Next", ans[cur] >= 0, 1, A_NEXT * 100);
                else Button("submit", 0, "Submit", answered() == NQ, 1, A_SUBMIT * 100);
            }
        }
      }
    }
}

// ---- host interface -------------------------------------------------------------------------
// Flat render command, 21 x 4 bytes. type: 1 rect, 2 border (uniform), 3 text, 5 clip start, 6 clip end, 7 GitHub mark.
typedef struct {
    int32_t type; float x, y, w, h; float r, g, b, a; float rtl, rtr, rbr, rbl;
    int32_t textPtr, textLen, fontSize, fontId; int32_t borderWidth, pad0, pad1, pad2;
} Cmd;
static Cmd cmds[512];
static char arenaMem[1 << 20];
static float W, H;

static void OnError(Clay_ErrorData e) { (void)e; }
static Clay_Dimensions Measure(Clay_StringSlice t, Clay_TextElementConfig *c, void *u) {
    (void)u;
    return (Clay_Dimensions){js_measure(t.chars, t.length, c->fontSize, c->fontId), c->fontSize * 1.3f};
}

EXPORT("init") int init(float w, float h) {
    W = w; H = h;
    Clay_SetMaxElementCount(256);
    uint32_t need = Clay_MinMemorySize();
    if (need > sizeof arenaMem) return -(int)need;
    Clay_Initialize(Clay_CreateArenaWithCapacityAndMemory(sizeof arenaMem, arenaMem), (Clay_Dimensions){w, h}, (Clay_ErrorHandler){OnError, 0});
    Clay_SetMeasureTextFunction(Measure, 0);
    reset();
    return 0;
}
EXPORT("resize") void resize(float w, float h) { W = w; H = h; }
EXPORT("pointer_move") void pointer_move(float x, float y) { px = x; py = y; }
EXPORT("pointer_click") void pointer_click(float x, float y) { px = x; py = y; clicked = 1; }
// key codes: 1 left, 2 right, 3 enter, 11..14 = option A..D
EXPORT("key") void key(int k) {
    if (done) { if (k == 3) act(A_RESTART * 100); return; }
    if (k == 1) act(A_BACK * 100);
    else if (k == 2) act(A_NEXT * 100);
    else if (k == 3) act((cur < NQ - 1 ? A_NEXT : A_SUBMIT) * 100);
    else if (k >= 11 && k <= 14) act(A_OPT * 100 + (k - 11));
}
EXPORT("take_link") int take_link(void) { int l = link; link = 0; return l; }
EXPORT("cursor") int cursor(void) { return clickable; }
EXPORT("commands") Cmd *commands(void) { return cmds; }
EXPORT("frame") int frame(float dt) {
    used = 0; pending = 0; clickable = 0; compact = W < 640;
    Clay_SetLayoutDimensions((Clay_Dimensions){W, H});
    Clay_SetPointerState((Clay_Vector2){px, py}, clicked);
    Clay_BeginLayout();
    Build();
    Clay_RenderCommandArray rc = Clay_EndLayout(dt);
    if (pending) act(pending);
    clicked = 0;

    int n = 0;
    for (int i = 0; i < rc.length && n < 512; i++) {
        Clay_RenderCommand *c = Clay_RenderCommandArray_Get(&rc, i);
        Cmd *o = &cmds[n];
        *o = (Cmd){.type = 0, .x = c->boundingBox.x, .y = c->boundingBox.y, .w = c->boundingBox.width, .h = c->boundingBox.height};
        switch (c->commandType) {
        case CLAY_RENDER_COMMAND_TYPE_RECTANGLE: {
            Clay_RectangleRenderData *d = &c->renderData.rectangle;
            o->type = 1; o->r = d->backgroundColor.r; o->g = d->backgroundColor.g; o->b = d->backgroundColor.b; o->a = d->backgroundColor.a;
            o->rtl = d->cornerRadius.topLeft; o->rtr = d->cornerRadius.topRight; o->rbr = d->cornerRadius.bottomRight; o->rbl = d->cornerRadius.bottomLeft;
        } break;
        case CLAY_RENDER_COMMAND_TYPE_BORDER: {
            Clay_BorderRenderData *d = &c->renderData.border;
            o->type = 2; o->r = d->color.r; o->g = d->color.g; o->b = d->color.b; o->a = d->color.a;
            o->rtl = d->cornerRadius.topLeft; o->rtr = d->cornerRadius.topRight; o->rbr = d->cornerRadius.bottomRight; o->rbl = d->cornerRadius.bottomLeft;
            o->borderWidth = d->width.left; // uniform borders only
        } break;
        case CLAY_RENDER_COMMAND_TYPE_TEXT: {
            Clay_TextRenderData *d = &c->renderData.text;
            o->type = 3; o->r = d->textColor.r; o->g = d->textColor.g; o->b = d->textColor.b; o->a = d->textColor.a;
            o->textPtr = (int32_t)(uintptr_t)d->stringContents.chars; o->textLen = d->stringContents.length;
            o->fontSize = d->fontSize; o->fontId = d->fontId;
        } break;
        case CLAY_RENDER_COMMAND_TYPE_CUSTOM: {
            Clay_CustomRenderData *d = &c->renderData.custom;
            const Clay_Color *col = d->customData;
            if (!col) continue;
            o->type = 7; o->r = col->r; o->g = col->g; o->b = col->b; o->a = col->a;
        } break;
        case CLAY_RENDER_COMMAND_TYPE_SCISSOR_START: o->type = 5; break;
        case CLAY_RENDER_COMMAND_TYPE_SCISSOR_END: o->type = 6; break;
        default: continue;
        }
        n++;
    }
    return n;
}
