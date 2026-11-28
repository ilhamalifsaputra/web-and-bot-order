/**
 * Customer-facing navigation handlers — port of customer.py (non-conversation
 * parts; the review + ticket-reply conversations live in src/conversations/).
 *
 * In PTB these were reached either as CommandHandlers or dispatched from
 * callbacks.py. Here they are plain `(ctx) => Promise<void>` functions; the
 * callback router (callbacks.ts) and main.ts wire them up. State that used to
 * live in `context.user_data` now lives on `ctx.session` (scratch + fields).
 */
import { InputFile } from "grammy";
import { getOrderFulfillment } from "@app/core/orderFulfillment";
import { config } from "@app/core/config";
import { botUsername } from "@app/core/runtime";
import { Decimal } from "@app/core/money";
import { canonicalProduct } from "@app/core/canonicalProduct";
import { fulfillmentSourceOf, hasSellableStock, usesLocalInventory } from "@app/core/productAvailability";
import { presentCanonicalCatalog, boundedCanonicalName } from "../util/canonicalPresenter";
import { noteUnknownUnits } from "../util/unknownUnits";
import { gameTopUpDenomLabel } from "../util/denominationLabel";
import { ensureUtc, localize, addDays } from "@app/core/datetime";
import { UserRole, OrderStatus, OrderKind, PaymentMethod, TicketStatus, SenderType, DeliveryType, CategoryGroup, customerStatusLabel, parseDisplayCurrency } from "@app/core/enums";
import { parseAdditionalFields, parseCustomerData } from "@app/core/deliveryFields";
import { logger } from "@app/core/logger";
import { CUSTOMER_SERVICES, serviceForCategoryGroup, usesNumberedSelection } from "@app/core/services";
import { canonicalGameRegion, deriveGameIdentities, gameScopePickers, groupProductsByGame, isBaseEdition, type GameGroup, type GameGroupMember } from "@app/core";
import {
  prisma,
  ownsTransactionMessageAt,
  userTotalSpent,
  listCatalogProducts,
  listCatalogProductsByGroup,
  listActiveCategoriesByGroup,
  getCategory,
  soldCountsByProduct,
  getCatalogProductWithDenominations,
  getDenomination,
  getDenominationWithProduct,
  countAvailableStock,
  availableStockCountsByDenomination,
  MAX_CART_ORDER_UNITS,
  getEffectiveTiers,
  priceLineWithTiers,
  countUserOrders,
  listUserOrders,
  getOrder,
  getUser,
  setUserLanguage,
  setUserPreferredCurrency,
  subscribeToRestock,
  productRating,
  soldCountForDenomination,
  soldCountForProduct,
  getSetting,
  getCanonicalRateContext,
  setSetting,
  searchCatalog,
  listUserTickets,
  listUserTicketsPaged,
  activeServiceGroups,
  isServiceActive,
  getTicketWithOrder,
  TICKET_REOPEN_WINDOW_DAYS,
  listTicketMessages,
} from "@app/db";
import { BotState, type MyContext } from "../context";
import { smartEdit, renderMenu, consumeInput, menuAnchor, MAX_CAPTION_LEN, editMenuOnTypedNavigation, isTypedNavigation, markTappedBubbleDeleted, noticeOnTypedNavigation, preferTextAnchor, tappedBubbleDeleted } from "../util/chat";
import { fitSections, tierDiscountApplies, tierSections, type CaptionSection } from "../util/tierDisplay";
import { BANNER_IMAGE_KEY, BANNER_FILEID_KEY, bannerPhotoArg } from "../util/banner";
import { productPhotoArg, cacheProductPhotoFileId } from "../util/productPhoto";
import { t } from "../util/i18n";
import { logErrorRef } from "../util/errors";
import { gameInputFieldsLabel, resolveGameInputFlags } from "../util/gameInfo";
import { esc, formatUsdtAmount, formatUsdtBalance, formatIdrFor, statusBadge, groupOrderItems, formatCountdown, formatFlashRemaining, priceIdr, ctxPriceFormatter, orderAmount, mixedAmount, renderBybitBscTrackingScreen, summarizeTicketOrder, truncLabel } from "../util/format";
import { effectiveUnitPrice, flashPrice, activeFlashPercent } from "@app/core/flash";
import { currentUsdtRate } from "../util/rate";
import * as ckb from "../keyboards/customer";
import { showFaq, showTerms } from "./static";

const PAGE_SIZE = 10;
// USDT-denominated figures only (wallet balance, commissions). Catalog prices
// are central Rupiah rendered in the buyer's display currency —
// ctxPriceFormatter(ctx, rate).price(v); order totals — orderAmount(o, decimals, lang).
// Every Rupiah/dollar figure takes the buyer's language (formatIdrFor(v, lang)).
const price = (v: Decimal.Value) => formatUsdtAmount(v);

// Bybit BSC's in-flight pre-delivery states — viewOrder() routes these
// through the live tracking screen instead of the generic order.detail path.
// Every other payment method never reaches these (Bybit BSC only).
const BSC_TRACKING_STATUSES: readonly string[] = [
  OrderStatus.PAYMENT_DETECTED,
  OrderStatus.CONFIRMING,
  OrderStatus.CONFIRMED,
];

// Rail label shown on the generic pending-payment screen (viewOrder) — reuses
// the exact copy already shown on the "pick a gateway" buttons
// (checkout.pay_*_btn / usdtMethodsKb), so the wording matches what the buyer
// tapped instead of inventing new copy. BINANCE_PAY (legacy manual transfer,
// retired for new orders) is deliberately absent — it keeps the original
// order.pending_payment_detail text below.
const PENDING_PAYMENT_METHOD_LABEL_KEYS: Partial<Record<string, string>> = {
  [PaymentMethod.BINANCE_INTERNAL]: "checkout.pay_internal_btn",
  [PaymentMethod.BYBIT]: "checkout.pay_bybit_btn",
  [PaymentMethod.BYBIT_BSC]: "checkout.pay_bybit_bsc_btn",
  [PaymentMethod.TOKOPAY]: "checkout.pay_qris_btn",
  [PaymentMethod.PAYDISINI]: "checkout.pay_paydisini_btn",
  [PaymentMethod.NOWPAYMENTS]: "checkout.pay_nowpayments_btn",
};

// --- session scratch accessors (mirror context.user_data keys) -------------
// browseEntries snapshots the mid-tier Product ids on the current page (the new
// flat catalog has no "group vs product" kind — every list row is a Product).
// variantId tracks which Denomination's (SKU/"variant") detail bubble is shown,
// and productId the parent Product whose picker we came from (so Back on the
// detail bubble returns to the picker, not all the way to the list). The order-
// flow fields (quantity/paymentMethod/invoiceId/orderId) mirror the single-bubble
// UX spec (botui.txt) — set when a buyNow* creates the order, source of truth for
// redraws not driven by a fresh callback (e.g. cancel→detail).
interface BrowseScratch {
  page?: number;
  browseEntries?: number[];
  /** Which list screen is showing — set by whichever of browseProductsFlat /
   * the edition-picker render / the region-picker render ran most recently.
   * "products" is written only by a NUMBERED list (Premium Apps,
   * usesNumberedSelection): it is the screen a typed digit resolves against
   * (browseEntries) and keeps the digit keyboard from being resent on a page
   * turn. An inline list (Game Top-up and every other service) deletes it and
   * writes no browseEntries. The Game Top-up pickers still record
   * "gameVariant" / "gameRegion" (with their inline-tap snapshots
   * gameVariantEntries / gameRegionEntries) so a typed "← Back" from a
   * lingering numbered keyboard, and the in-place "use the buttons" re-render
   * of a typed digit, know which picker is showing; digits never resolve
   * against them.
   * Undefined on a numbered scope means "products" too — an in-flight session
   * that predates this field never set it. */
  activeNumberedScreen?: "products" | "gameVariant" | "gameRegion";
  /** The active Category scope for the flat product list (Products entry
   * flow's third step) — set by browseCategoryEntry, read by
   * browseProductsFlat. Undefined means no category scope (shouldn't
   * normally happen once the group/category picker is the only path into
   * browseProductsFlat, but a deep link or stale session could still land
   * here). */
  categoryId?: number;
  /** The CategoryGroup the active/last-viewed category belongs to — lets
   * handleBackButton return to the right category picker without a DB read. */
  group?: string;
  /** Snapshot of the variant options rendered by the current variant picker
   * (browseCategoryEntry) — pickGameVariant resolves its tapped inline index
   * (`gvar:<cat>:<i>`) against this, so a catalog change between render and
   * tap cannot shift the options. Written with the picker itself; no digit
   * keyboard or companion message is involved. */
  gameVariantEntries?: { label: string; emoji: string | null }[];
  /** The Game Top Up variant (Product.gameVariant) resolved for the active
   * browse session — null means "this category has no variant dimension" (0
   * or 1 distinct variant, so the picker was skipped), distinct from
   * undefined (no Game Top Up navigation has happened yet this session). */
  resolvedGameVariant?: string | null;
  /** The resolved variant's emoji (Product.gameVariantEmoji), carried
   * forward from enterGameVariant so browseProduct can prefix it onto each
   * denomination's compact button label without a redundant query. */
  gameVariantEmoji?: string | null;
  /** Snapshot of the region options rendered by the current region picker —
   * pickGameRegion resolves its tapped index against this. */
  gameRegionEntries?: string[];
  /** The Game Top Up region resolved for the active browse session — same
   * null-vs-undefined contract as resolvedGameVariant. */
  resolvedGameRegion?: string | null;
  /** Set true by browseCategoryEntry when the active category is a mixed
   * GAME_TOPUP category (some products carry a gameVariant, some don't):
   * the variant/region pickers are skipped entirely and browseProductsFlat
   * must NOT apply the gameVariant/gameRegion filter, or the labelled
   * products would vanish. Deleted on every non-mixed path. */
  gameVariantDimensionSkipped?: boolean;
  /** Set true by enterGameVariant when the resolved variant scope is MIXED on
   * region (some eligible products carry a gameRegion, some don't): the region
   * picker and the region filter are skipped, and browseProductsFlat keeps the
   * variant filter but leaves the gameRegion key out, so unlabelled products
   * stay visible. Deleted on every non-mixed path. */
  gameRegionDimensionSkipped?: boolean;
  /** Which Game Top-up pickers were really shown for the current category
   * scope (`categoryId`). Back from the product list reads it (listBackTarget):
   * region picker shown → back to it; else edition picker shown → back to it;
   * else the category level. Reset by browseCategoryEntry for every category
   * entry, rewritten by enterGameVariant, and deleted by browseGroups /
   * browseCategoriesInGroup, so a flag from another scope is never read (it
   * is also ignored unless its categoryId matches the current scope). */
  shownPickers?: { categoryId: number; variant: boolean; region: boolean };
  /** The GAME LEVEL scope: a Game Top-up category holding several games
   * (usesGameLevel) shows a game list first; this records the game opened in
   * it, the edition / region picked inside that game (absent = that level
   * was not filtered: skipped, single-valued or mixed) and which of the game's
   * pickers were really shown, so Back steps over every auto-skipped screen
   * (listBackTarget / gameRegionPickerBackTarget). Only honoured while its
   * categoryId is the current scope; deleted by every catalog entry above the
   * game level, search, Popular and the game list itself. Region and edition
   * are the DERIVED values (deriveGameIdentity), never raw columns. */
  gameScope?: {
    categoryId: number;
    gameKey: string;
    edition?: string;
    region?: string;
    editionShown: boolean;
    regionShown: boolean;
  };
  /** Snapshot of the game-level screen currently showing (game list, a
   * game's edition picker or region picker): which kind it is and the values
   * its index buttons point at. A `game` / `ged` / `grg` tap resolves only
   * against the screen of its own kind; once the screen moved on (any other
   * render deletes or replaces it) an old or repeated tap is a stale screen —
   * a toast, never a new bubble. */
  gamePicker?: { kind: "games" | "editions" | "regions"; categoryId: number; entries: string[] };
  /** The game list page last shown (its Back target returns to it). */
  gameListPage?: number;
  /** True while the screen showing is a catalog screen (service / category /
   * edition / region picker, product list, pack picker, pack detail). Every
   * render (smartEdit / renderMenu / menuAnchor) clears it and each catalog
   * render sets it again right after (markCatalogScreen), so it is false on
   * review, payment, QR wait, wizard prompts, receipts, search results and
   * Popular. Gates the typed "← Back" (handleBackButton). */
  catalogScreen?: boolean;
  /** Where the open product was reached from when it was not the catalog
   * list: a search results page or the Popular list (both open products via
   * `browse:pick:<id>`, which carries no origin — its 4th segment is the
   * picker page). Set when those screens render; deleted by every catalog
   * entry (browseGroups / browseCategoriesInGroup / browseCategoryEntry /
   * browseProductsFlat) and the main menu, so a stale origin is never used.
   * Read by originBackTarget for the pack picker / detail Back. */
  browseOrigin?: { kind: "search"; page: number } | { kind: "popular" };
  /** The product opened straight from a region/edition holding exactly one
   * product (enterGameRegion's collapse): its one-line list was never shown,
   * so its picker/detail Back goes to the screen above that list
   * (productBackTarget). Only honoured for this product id; deleted by every
   * catalog entry and the main menu, like browseOrigin. */
  skippedListProductId?: number;
  /** True only between the "Search again" prompt and the next typed text: that
   * text is the Game Top Up search query. Cleared by every screen render
   * (smartEdit/menuAnchor/renderMenu) and every other callback tap, so it can
   * never swallow a reply-keyboard label or a later unrelated message. */
  searchAwaiting?: boolean;
  /** The last Game Top Up search's hits (JSON-safe), paged by `search:page:<n>`. */
  searchSnapshot?: { query: string; hits: ckb.SearchHit[] };
  productId?: number;
  /** 0-based picker page browseProduct last rendered for `productId`. */
  productPage?: number;
  variantId?: number;
  quantity?: number;
  paymentMethod?: string;
  invoiceId?: string;
  orderId?: number;
}
const sc = (ctx: MyContext) => ctx.session.scratch as BrowseScratch & Record<string, unknown>;

function requireUser(ctx: MyContext) {
  const u = ctx.session.dbUser;
  if (!u) throw new Error("customer handler reached without a registered user");
  return u;
}

// ---------------------------------------------------------------------------
// /start + dashboard
// ---------------------------------------------------------------------------

// Optional banner shown above the main menu and product list. The value is a
// web-admin upload path or a legacy Telegram file_id; uploads are sent via
// InputFile and the resulting file_id is cached (util/banner.ts).
async function bannerArg(): Promise<{ photo: string | InputFile; needsCache: boolean } | undefined> {
  const [value, cached] = await Promise.all([
    getSetting(prisma, BANNER_IMAGE_KEY),
    getSetting(prisma, BANNER_FILEID_KEY),
  ]);
  return bannerPhotoArg(value, cached);
}

const cacheBannerFileId = async (fileId: string): Promise<void> => {
  await setSetting(prisma, BANNER_FILEID_KEY, fileId);
};

/** renderMenu with the configured banner (if any) + file_id caching.
 * `opts.replaceTapped`: an inline catalog screen — see util/chat.ts RenderOptions. */
async function renderMenuBanner(
  ctx: MyContext,
  text: string,
  replyMarkup: Parameters<typeof renderMenu>[2],
  opts?: { replaceTapped?: boolean },
): Promise<void> {
  const b = await bannerArg();
  await renderMenu(ctx, text, replyMarkup, b?.photo, b?.needsCache ? cacheBannerFileId : undefined, opts);
}

async function buildDashboardText(ctx: MyContext): Promise<string> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const tg = ctx.from!;
  const name = esc([tg.first_name, tg.last_name].filter(Boolean).join(" ") || tg.username || "");

  const spent = await userTotalSpent(prisma, info.id);

  const nowStr = localize(new Date(), "cccc, dd LLLL yyyy HH:mm:ss");

  return t(ctx, "start.dashboard", {
    name,
    now: nowStr,
    tg_id: tg.id,
    username: tg.username ? `@${tg.username}` : "—",
    spent: mixedAmount(spent.idr, spent.usdt, lang),
  });
}

async function backToHome(ctx: MyContext): Promise<void> {
  ctx.session.state = BotState.HOME;
  delete sc(ctx).productId;
  delete sc(ctx).variantId;
  ctx.session.awaitingQtyDenomId = undefined;
  await renderHome(ctx);
}

/** Home dashboard with its menu reply keyboard (which replaces any numbered one). */
async function renderHome(ctx: MyContext): Promise<void> {
  const text = await buildDashboardText(ctx);
  await renderMenuBanner(ctx, text, ckb.mainPersistentKb(ctx.session.lang));
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;
  delete sc(ctx).gamePicker;
}

/**
 * The typed "← Back" key of the numbered reply keyboard. That keyboard stays
 * on screen after the catalog (review, payment, QR wait, wizard prompts,
 * receipts), so Back navigates the catalog only while a catalog screen is the
 * one showing (`scratch.catalogScreen`, set by each catalog render and cleared
 * by every other render) or from the quantity prompt (its Cancel goes to the
 * same detail). Anywhere else it does exactly what the typed Menu key does.
 *
 * A catalog Back edits the bot-owned menu bubble (menuMsgId) in place, like a
 * wizard anchor, and then deletes the typed "← Back" (accepted typed input;
 * a failed delete is ignored). Only Home is a fresh send: its menu reply
 * keyboard cannot ride on an edit.
 */
async function handleBackButton(ctx: MyContext): Promise<void> {
  if (ctx.session.awaitingQtyDenomId == null && !sc(ctx).catalogScreen) {
    await backToHome(ctx);
    return;
  }
  editMenuOnTypedNavigation(ctx);
  await navigateCatalogBack(ctx);
  await consumeInput(ctx);
}

async function navigateCatalogBack(ctx: MyContext): Promise<void> {
  const qtyDenomId = ctx.session.awaitingQtyDenomId;
  if (qtyDenomId != null) {
    ctx.session.awaitingQtyDenomId = undefined;
    await browseDenomination(ctx, qtyDenomId);
    return;
  }
  // Viewing a denomination detail → step back to its parent product's picker.
  if (sc(ctx).variantId != null && sc(ctx).productId != null) {
    await browseProduct(ctx, sc(ctx).productId!, sc(ctx).productPage ?? 0);
    return;
  }
  // Viewing a picker (product but no denomination), or a collapsed/deep-link
  // detail (denomination but no parent picker) → back to the search results /
  // Popular list it was opened from (the same target as its inline Back),
  // else to the product list on the page it was opened from (same as the
  // inline Back, browseResume); browseProductsFlat clamps the page if the
  // list has shrunk since. Never the main menu (don't strand the user).
  if (sc(ctx).productId != null || sc(ctx).variantId != null) {
    const variantId = sc(ctx).variantId;
    const productId = sc(ctx).productId ?? (variantId != null ? (await getDenomination(prisma, variantId))?.productId : undefined);
    const target = productId != null ? await productBackTarget(ctx, productId) : (originBackTarget(ctx) ?? ckb.cb("browse", "prods"));
    if (target === ckb.cb("browse", "prods")) await resumeProductList(ctx);
    else await navigateBack(ctx, target);
    return;
  }
  // Viewing a Game Top-up picker → where that picker's own inline Back goes.
  const categoryId = sc(ctx).categoryId;
  // The game level first: the game list, or one game's edition / region picker.
  const gamePicker = sc(ctx).gamePicker;
  if (categoryId != null && gamePicker?.categoryId === categoryId) {
    if (gamePicker.kind === "games") await navigateBack(ctx, await categoryLevelBackTarget(sc(ctx).group));
    else if (gamePicker.kind === "editions") await navigateBack(ctx, gameListTarget(ctx, categoryId));
    else await navigateBack(ctx, gameRegionPickerBackTarget(ctx, categoryId));
    return;
  }
  const screen = sc(ctx).activeNumberedScreen;
  if (categoryId != null && screen === "gameRegion") {
    await navigateBack(ctx, await regionPickerBackTarget(ctx, categoryId));
    return;
  }
  if (categoryId != null && screen === "gameVariant") {
    await navigateBack(ctx, await categoryLevelBackTarget(sc(ctx).group));
    return;
  }
  // Viewing a product list (category-scoped, or Premium Apps' flat group
  // list) → the same target the list's own Back key carries.
  await navigateBack(ctx, await listBackTarget(ctx));
}

/** The customer services enabled for the bot, in registry order. */
async function enabledCustomerServices() {
  const enabledGroups = await activeServiceGroups(prisma, "bot");
  return CUSTOMER_SERVICES.filter((service) => enabledGroups.has(service.group));
}

/**
 * Back target of a screen whose parent is the service picker. The single home
 * of the lone-service rule: with only one service enabled, browseGroups
 * auto-skips its picker straight back into that service, so a Back aimed at
 * the picker would bounce into the very screen it left. Back goes to the main
 * menu instead. Recomputed fresh on every call (an admin can toggle a
 * service between screens).
 */
async function upToServicesTarget(): Promise<string> {
  return (await enabledCustomerServices()).length === 1 ? ckb.cb("menu", "main") : ckb.cb("browse", "grps");
}

/**
 * Back target of a screen whose parent is the category picker. A registered
 * service other than Premium Apps (Game Top-up, or any service added later)
 * with 2+ active categories shows that picker (browseCategoriesInGroup); a
 * single category is auto-skipped, Premium Apps never shows categories, and an
 * unknown group has none, so those step over it to the service level
 * (upToServicesTarget). Recomputed fresh, not trusted from a stored "was it
 * skipped" flag.
 */
async function categoryLevelBackTarget(group: string | undefined): Promise<string> {
  if (group != null && group !== CategoryGroup.PREMIUM_APPS && CUSTOMER_SERVICES.some((service) => service.group === group)) {
    const categories = await listActiveCategoriesByGroup(prisma, group, "bot");
    if (categories.length > 1) return ckb.cb("browse", "grp", group);
  }
  return upToServicesTarget();
}

/** The pickers recorded for `categoryId`'s Game Top-up scope, or undefined
 * when the record belongs to another scope (or the scope is not a game). */
function shownPickersFor(ctx: MyContext, categoryId: number): BrowseScratch["shownPickers"] {
  const shown = sc(ctx).shownPickers;
  return sc(ctx).group === CategoryGroup.GAME_TOPUP && shown?.categoryId === categoryId ? shown : undefined;
}

/**
 * Back target of the product list (Game Top-up and Premium Apps) — the single
 * source of truth for the list's Back key (reply keyboard and the multi-page
 * inline row) and for handleBackButton. Follows the screens really shown for
 * this scope, stepping over every auto-skipped one:
 *   region picker shown → re-render it (`browse:gregs:<cat>`);
 *   else edition picker shown → re-render it (`browse:gvars:<cat>`);
 *   else the category level (category picker, service picker or main menu).
 * Premium Apps' flat group list (no category) goes up to the service level; an
 * unscoped list goes to the main menu.
 */
async function listBackTarget(ctx: MyContext): Promise<string> {
  const categoryId = sc(ctx).categoryId;
  if (categoryId != null) {
    // The game level: the game's region picker if shown, else its edition
    // picker if shown, else the game list (never a screen that was skipped).
    const scope = gameScopeFor(ctx, categoryId);
    if (scope) {
      if (scope.regionShown) return ckb.cb("browse", "grgs", categoryId);
      if (scope.editionShown) return ckb.cb("browse", "geds", categoryId);
      return gameListTarget(ctx, categoryId);
    }
    const shown = shownPickersFor(ctx, categoryId);
    if (shown?.region) return ckb.cb("browse", "gregs", categoryId);
    if (shown?.variant) return ckb.cb("browse", "gvars", categoryId);
    return categoryLevelBackTarget(sc(ctx).group);
  }
  if (sc(ctx).group) return upToServicesTarget();
  return ckb.cb("menu", "main");
}

/** The empty product list's keyboard: the same Back the list itself would
 * carry (listBackTarget — Premium's flat list goes up to the service level, a
 * Game Top-up category to the picker really shown above it), plus Menu unless
 * that Back already is the main menu. */
async function emptyListKb(ctx: MyContext) {
  return ckb.backKb(ctx.session.lang, await listBackTarget(ctx));
}

/**
 * Back target of a pack picker / detail opened from the catalog: the search
 * results / Popular list it came from (originBackTarget); else, when the
 * one-product list was auto-skipped for this product (a region or edition
 * holding exactly one product, enterGameRegion), the screen above that list
 * (listBackTarget: region picker, edition picker or category level) so Back
 * never shows a list the buyer never saw; else the product list.
 */
async function productBackTarget(ctx: MyContext, productId: number): Promise<string> {
  const origin = originBackTarget(ctx);
  if (origin) return origin;
  if (sc(ctx).skippedListProductId === productId) return listBackTarget(ctx);
  return ckb.cb("browse", "prods");
}

/** The game-level scope recorded for `categoryId`, or undefined when it
 * belongs to another scope (or the scope is not a game). */
function gameScopeFor(ctx: MyContext, categoryId: number): BrowseScratch["gameScope"] {
  const scope = sc(ctx).gameScope;
  return sc(ctx).group === CategoryGroup.GAME_TOPUP && scope?.categoryId === categoryId ? scope : undefined;
}

/** `browse:games:<cat>:<page>` — the game list on the page last shown. */
function gameListTarget(ctx: MyContext, categoryId: number): string {
  return ckb.cb("browse", "games", categoryId, sc(ctx).gameListPage ?? 0);
}

/** Back target of one game's region picker: that game's edition picker when
 * it was really shown, else the game list. */
function gameRegionPickerBackTarget(ctx: MyContext, categoryId: number): string {
  return gameScopeFor(ctx, categoryId)?.editionShown ? ckb.cb("browse", "geds", categoryId) : gameListTarget(ctx, categoryId);
}

/** Back target of the region picker: the edition picker when one was really
 * shown for this scope, else the category level. Matches the regionBackTarget
 * the forward paths give gameRegionPickerKb. */
async function regionPickerBackTarget(ctx: MyContext, categoryId: number): Promise<string> {
  return shownPickersFor(ctx, categoryId)?.variant
    ? ckb.cb("browse", "gvars", categoryId)
    : categoryLevelBackTarget(sc(ctx).group);
}

/**
 * Back target of a pack picker / detail opened from search results or the
 * Popular list (scratch.browseOrigin), or undefined when it was opened from
 * the catalog (the caller then keeps its `browse:prods` / picker target).
 * A search origin is used only while its snapshot still has that page —
 * searchPage would answer a stale screen otherwise — and falls back to the
 * main menu.
 */
function originBackTarget(ctx: MyContext): string | undefined {
  const origin = sc(ctx).browseOrigin;
  if (origin?.kind === "popular") return ckb.cb("browse", "popular");
  if (origin?.kind === "search") {
    const snap = sc(ctx).searchSnapshot;
    const totalPages = snap ? Math.max(1, Math.ceil(snap.hits.length / PAGE_SIZE)) : 0;
    return Number.isInteger(origin.page) && origin.page >= 0 && origin.page < totalPages
      ? ckb.cb("search", "page", origin.page)
      : ckb.cb("menu", "main");
  }
  return undefined;
}

/** A typed Back to the product list: the current category's list (its game
 * list when the category has the game level and no game is open), else the
 * unscoped list on its page, as before. */
async function resumeProductList(ctx: MyContext): Promise<void> {
  if (sc(ctx).categoryId != null) await browseResume(ctx);
  else await browseProductsFlat(ctx, sc(ctx).page ?? 0);
}

/** Render a Back target (callback data as carried by an inline Back button);
 * used by a typed Back and by a Back whose own screen no longer applies. */
async function navigateBack(ctx: MyContext, target: string): Promise<void> {
  const [, domain, action, arg, arg2] = target.split(":");
  if (domain === "browse") {
    if (action === "grps") return browseGroups(ctx);
    if (action === "grp" && arg) return browseCategoriesInGroup(ctx, arg);
    if (action === "gvars" && arg) return browseCategoryEntry(ctx, Number(arg));
    if (action === "gregs" && arg) return backToRegionPicker(ctx, Number(arg));
    if (action === "games" && arg) return browseGameList(ctx, Number(arg), Number(arg2 ?? 0));
    if (action === "geds" && arg) return backToGameEditionPicker(ctx, Number(arg));
    if (action === "grgs" && arg) return backToGameRegionPicker(ctx, Number(arg));
    if (action === "prods") return resumeProductList(ctx);
    if (action === "popular") return browsePopular(ctx);
  }
  // originBackTarget only yields a page the snapshot still has.
  if (domain === "search" && action === "page" && sc(ctx).searchSnapshot) return renderGameSearchPage(ctx, Number(arg));
  await backToHome(ctx);
}

/**
 * `browse:gregs:<categoryId>` — Back from the product list to the region
 * picker that was shown for this scope. Rebuilds the picker from the stored
 * edition (resolvedGameVariant) and a fresh region query — the list render
 * deleted the old region snapshot — and edits the tapped bubble; nothing else
 * is sent. A tap from another scope (an old bubble) is a stale screen. If the
 * catalog changed so that the region picker would now be skipped, Back steps
 * over it.
 */
export async function backToRegionPicker(ctx: MyContext, categoryId: number): Promise<void> {
  const shown = Number.isInteger(categoryId) && sc(ctx).categoryId === categoryId ? shownPickersFor(ctx, categoryId) : undefined;
  if (!shown?.region) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
    else await navigateBack(ctx, await listBackTarget(ctx));
    return;
  }
  // Reached from a product photo too (a one-product region's detail): a text picker.
  await dropProductPhoto(ctx);
  const gameVariant = sc(ctx).resolvedGameVariant ?? null;
  const [{ regions, regionlessCount }, regionBack] = await Promise.all([
    categoryMembers(categoryId).then((members) => memberRegions(members, gameVariant)),
    regionPickerBackTarget(ctx, categoryId),
  ]);
  if (regions.length > 1 && regionlessCount === 0) {
    await enterGameVariant(ctx, categoryId, gameVariant, sc(ctx).gameVariantEmoji ?? null, regionBack, { variantShown: shown.variant });
    return;
  }
  await navigateBack(ctx, regionBack);
}

/** Send the numbered reply keyboard of a NUMBERED product list (Premium Apps;
 * usesNumberedSelection) as its one companion message. A Back render (`back`)
 * never sends it: Back edits in place and never stacks a companion message. An
 * inline service never calls this. */
async function sendNumberedKeyboard(ctx: MyContext, keyboard: ReturnType<typeof ckb.productsPersistentKb>, back = false): Promise<void> {
  if (back) return;
  await ctx.reply(t(ctx, "browse.use_numbers"), { reply_markup: keyboard });
}

/** Re-render the catalog screen an inline-scope buyer is on (handleProductNumber's
 * "use the buttons" answer to a typed digit): the open pack detail / pack
 * picker, else the edition / region picker showing, else the product list of
 * the current scope on its page, else the scope's category picker. */
async function rerenderInlineScreen(ctx: MyContext): Promise<void> {
  const s = sc(ctx);
  if (s.variantId != null) return browseDenomination(ctx, s.variantId);
  if (s.productId != null) return browseProduct(ctx, s.productId, s.productPage ?? 0);
  if (s.categoryId != null && s.gamePicker?.categoryId === s.categoryId) {
    if (s.gamePicker.kind === "games") return browseGameList(ctx, s.categoryId, s.gameListPage ?? 0);
    if (s.gamePicker.kind === "editions") return backToGameEditionPicker(ctx, s.categoryId);
    return backToGameRegionPicker(ctx, s.categoryId);
  }
  if (s.categoryId != null && s.activeNumberedScreen === "gameRegion") return backToRegionPicker(ctx, s.categoryId);
  if (s.categoryId != null && s.activeNumberedScreen === "gameVariant") return browseCategoryEntry(ctx, s.categoryId);
  if (s.categoryId != null) return browseProductsFlat(ctx, s.page ?? 0);
  if (s.group) return browseCategoriesInGroup(ctx, s.group);
  return backToHome(ctx);
}

/** The screen just rendered is a catalog screen: a typed "← Back" may navigate
 * from it (see BrowseScratch.catalogScreen). Call right after the render. */
function markCatalogScreen(ctx: MyContext): void {
  sc(ctx).catalogScreen = true;
}

/** `t.me/<bot>?start=prod_<id>` → the Denomination/SKU id (share links), or
 * undefined when the command carries no such deep link. */
function deepLinkDenomId(ctx: MyContext): number | undefined {
  const args = (ctx.match && typeof ctx.match === "string" ? ctx.match : "").trim().split(/\s+/).filter(Boolean);
  if (!args.length || !args[0]!.startsWith("prod_")) return undefined;
  const denomId = parseInt(args[0]!.slice(5), 10);
  return isNaN(denomId) ? undefined : denomId;
}

/**
 * `/start` — runs the language→currency onboarding wizard (setLanguage →
 * setCurrency) only for a user who hasn't finished it yet (no
 * `preferredCurrency` set). A user who already has both goes straight to the
 * Home dashboard, same as `/menu` — re-running the full wizard on every
 * `/start` regardless of prior setup was a real reported bug (every restart
 * forced language+currency again); `/language`/`/currency` remain the
 * dedicated commands for changing either later. A `prod_<id>` deep link is
 * remembered and opened once currency is picked (only reachable for a user
 * still mid-onboarding).
 *
 * `ref_<code>` referral attribution happens in the registeredUser middleware
 * (apps/order-bot/src/middleware.ts), not here: that's what actually creates
 * the User row for a brand-new customer, and it always runs before this
 * handler — upsertUser only ever applies referredByCode on the row's initial
 * creation, so calling it again here would be a no-op every time.
 */
export async function startCommand(ctx: MyContext): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  delete sc(ctx).browseEntries;
  delete sc(ctx).page;
  ctx.session.state = BotState.HOME;

  if (ctx.session.dbUser?.preferredCurrency) {
    ctx.session.onboarding = null;
    await showMainMenu(ctx);
    return;
  }

  ctx.session.pendingDeepLinkDenomId = deepLinkDenomId(ctx);
  ctx.session.onboarding = "language";
  await showLanguageMenu(ctx);
}

/** `/menu` (and /cancel's fallback) — straight to the Home dashboard. */
export async function menuCommand(ctx: MyContext): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  // A deep-linked product was not opened from search/Popular, nor from a skipped list.
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;

  // Deep-link: prod_<id> → open a denomination detail bubble directly.
  const denomId = deepLinkDenomId(ctx);
  if (denomId !== undefined) {
    // Not opened from a pack picker: a product left open earlier must not
    // become this detail's parent (its Back would open an unrelated picker).
    delete sc(ctx).productId;
    delete sc(ctx).productPage;
    delete sc(ctx).variantId;
    await browseDenomination(ctx, denomId);
    return;
  }

  delete sc(ctx).browseEntries;
  delete sc(ctx).page;

  ctx.session.state = BotState.HOME;
  await renderHome(ctx);
}

export async function showMainMenu(ctx: MyContext): Promise<void> {
  ctx.session.state = BotState.HOME;
  await renderHome(ctx);
}

// Universal /cancel when no conversation is active.
export async function cancelCommand(ctx: MyContext): Promise<void> {
  ctx.session.scratch = {};
  ctx.session.awaitingQtyDenomId = undefined;
  await ctx.reply(t(ctx, "conv.cancelled_idle"));
  await menuCommand(ctx);
}

// ---------------------------------------------------------------------------
// Browse — flat product list, numbered selection (type or tap)
// ---------------------------------------------------------------------------

/**
 * First step of the "🛍 Products" entry point — the two-bucket group picker
 * (Category.group). Clears any category/group/product scope left over from a
 * previous browse session so a fresh entry never resumes mid-category.
 */
export async function browseGroups(ctx: MyContext): Promise<void> {
  const lang = ctx.session.lang;
  await dropProductPhoto(ctx);
  delete sc(ctx).categoryId;
  delete sc(ctx).group;
  delete sc(ctx).productId;
  // Finding I3 (final-review): this is the true top of the Products flow — a
  // fresh entry must never resume a leftover Game Top Up variant/region
  // navigation state from a previous browse session (wrong emoji leaking onto
  // an unrelated product, or a stale index resolving against the wrong list).
  delete sc(ctx).gameVariantEmoji;
  delete sc(ctx).gameVariantEntries;
  delete sc(ctx).gameRegionEntries;
  delete sc(ctx).resolvedGameVariant;
  delete sc(ctx).resolvedGameRegion;
  delete sc(ctx).gameVariantDimensionSkipped;
  delete sc(ctx).gameRegionDimensionSkipped;
  delete sc(ctx).shownPickers;
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;
  // Finding I2 (final-review): this screen renders without going through
  // browseProductsFlat/the variant-picker-render/the region-picker-render —
  // none of which run here — so a leftover "gameVariant"/"gameRegion" from a
  // picker two screens back must be cleared here too, or a stray typed digit
  // on this screen would resolve against an emptied picker snapshot instead
  // of falling through to the product-list default.
  delete sc(ctx).activeNumberedScreen;
  forgetGameLevel(ctx);
  const enabledServices = await enabledCustomerServices();
  if (enabledServices.length === 1) {
    // Mirrors browseCategoriesInGroup's own single-category skip: a lone
    // enabled service is no real choice, so don't make the customer tap it.
    await browseCategoriesInGroup(ctx, enabledServices[0]!.group);
    return;
  }
  await smartEdit(
    ctx,
    t(ctx, "browse.group_picker_title"),
    ckb.groupPickerKb(lang, enabledServices),
  );
  markCatalogScreen(ctx);
}

/**
 * Second step — one button per active Category within the tapped group.
 * Records `group` in scratch (read back by handleBackButton) regardless of
 * whether the group turns out to be empty, so Back from the empty-state
 * screen still returns to the same category picker rather than the group
 * picker.
 */
export async function browseCategoriesInGroup(ctx: MyContext, group: string): Promise<void> {
  const lang = ctx.session.lang;
  const service = CUSTOMER_SERVICES.find((entry) => entry.group === group);
  if (!service) {
    await browseGroups(ctx);
    return;
  }
  await dropProductPhoto(ctx);
  delete sc(ctx).categoryId;
  delete sc(ctx).productId;
  // Finding I5-followup (final-review): mirrors browseGroups — a stale tap on
  // an older group-picker bubble must not let a PREVIOUS category's variant/
  // region navigation state (gameVariantEntries/gameRegionEntries/etc.)
  // survive into this group, where a subsequent pickGameVariant/
  // enterGameRegion tap could resolve against the wrong entries while
  // browseProductsFlat's group filter now points at the NEW group.
  delete sc(ctx).gameVariantEmoji;
  delete sc(ctx).gameVariantEntries;
  delete sc(ctx).gameRegionEntries;
  delete sc(ctx).resolvedGameVariant;
  delete sc(ctx).resolvedGameRegion;
  delete sc(ctx).gameVariantDimensionSkipped;
  delete sc(ctx).gameRegionDimensionSkipped;
  delete sc(ctx).shownPickers;
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;
  // Finding I2 (final-review): same reasoning as browseGroups' own reset
  // above — this screen (both its empty-state and its normal category-list
  // render below) never goes through browseProductsFlat/a picker render, so
  // a leftover "gameVariant"/"gameRegion" must be cleared here too.
  delete sc(ctx).activeNumberedScreen;
  forgetGameLevel(ctx);
  sc(ctx).group = group;

  // Premium Apps is intentionally one flat product catalog. Categories remain
  // useful admin metadata, but presenting them to customers adds a redundant
  // click and can split closely related apps across separate screens.
  if (group === CategoryGroup.PREMIUM_APPS) {
    await browseProductsFlat(ctx, 0);
    return;
  }

  const categories = await listActiveCategoriesByGroup(prisma, group, "bot");
  const groupLabel = t(ctx, service.translationKey);
  const upTarget = await upToServicesTarget();
  if (!categories.length) {
    await smartEdit(ctx, t(ctx, "browse.category_picker_empty"), ckb.categoryPickerKb([], lang, upTarget));
    markCatalogScreen(ctx);
    return;
  }
  if (categories.length === 1) {
    // Mirrors browseCategoryEntry's variant/region skip: a single active
    // category is no real choice, so skip this picker entirely. Back target
    // is the service level (the group picker, or the main menu for a lone
    // service), not this now-never-shown screen.
    await browseCategoryEntry(ctx, categories[0]!.id, upTarget);
    return;
  }
  const gameListHint = group === CategoryGroup.GAME_TOPUP ? `\n${t(ctx, "hint.game_list")}` : "";
  await smartEdit(ctx, t(ctx, "browse.category_picker_title", { group: groupLabel }) + gameListHint, ckb.categoryPickerKb(categories, ctx.session.lang, upTarget));
  markCatalogScreen(ctx);
}

/**
 * Third step — a customer tapped one Category. This is the fix for the
 * long-standing bug where "🛍 Products" showed one flat list mixing every
 * category's products together (§3's original design mistakenly skipped
 * category scoping).
 *
 * A Premium Apps category (or one with no group) goes straight to the flat
 * product list (browseProductsFlat) — this half of the function is Part-1's
 * original behavior, unchanged forever. A Game Top Up category instead steps
 * through an optional variant picker then an optional region picker before
 * landing on the (now variant/region-scoped) product list — each step is
 * skipped when the category has 0 or 1 distinct value for that dimension, so
 * a category with a single edition/region never shows a pointless 1-button
 * picker. Every picker here is inline-only (no digit keyboard, no companion
 * message), so a Back re-render (`browse:gvars`) is the same single edit.
 */
export async function browseCategoryEntry(ctx: MyContext, categoryId: number, backTarget?: string): Promise<void> {
  // A Back from a product photo lands on a text picker: drop the photo first.
  await dropProductPhoto(ctx);
  sc(ctx).categoryId = categoryId;
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;
  // A new category scope: no product picker/detail is open any more, so a
  // typed Back must not resolve against a leftover one.
  delete sc(ctx).productId;
  delete sc(ctx).variantId;
  // A category entry starts above any game: no game scope or game screen left.
  forgetGameLevel(ctx);
  const category = await getCategory(prisma, categoryId);
  if (!category || !category.isActive || !(await isServiceActive(prisma, category.group as CategoryGroup | null, "bot"))) {
    await browseGroups(ctx);
    return;
  }
  // Finding I4 (final-review): always trust the fresh DB value. The old
  // `category.group ?? sc(ctx).group` fallback meant a category an admin had
  // just reclassified to null/a different group, re-entered via a stale
  // `v1:browse:cat:<id>` button, would keep whatever group scratch happened
  // to have from a PREVIOUS category — silently misapplying a Game Top Up
  // variant/region filter (or skipping one) that no longer matches reality.
  sc(ctx).group = category.group ?? undefined;

  if (category.group !== CategoryGroup.GAME_TOPUP) {
    // Finding I3 (final-review): a non-GAME_TOPUP category can never have a
    // variant/region navigation state — clear every field that flow can set,
    // not just the two "resolved" ones, or a leftover gameVariantEmoji/
    // gameVariantEntries/gameRegionEntries from an EARLIER Game Top Up
    // category could still leak into this one (wrong emoji on a denomination
    // button, or a stale index resolving against the wrong list).
    delete sc(ctx).resolvedGameVariant;
    delete sc(ctx).resolvedGameRegion;
    delete sc(ctx).gameVariantEmoji;
    delete sc(ctx).gameVariantEntries;
    delete sc(ctx).gameRegionEntries;
    delete sc(ctx).gameVariantDimensionSkipped;
    delete sc(ctx).gameRegionDimensionSkipped;
    delete sc(ctx).shownPickers;
    await browseProductsFlat(ctx, 0);
    return;
  }

  // Fresh record for this category scope: no picker shown yet (the variant
  // render below and enterGameVariant fill it in as pickers really render).
  sc(ctx).shownPickers = { categoryId, variant: false, region: false };

  // The GAME LEVEL: a category holding several games (the shape a Digiflazz
  // import leaves: one "Game Top Up" category, every game flat inside it)
  // shows one button per game first; editions and regions are then picked
  // per game, never across games (usesGameLevel). The category-level pickers
  // below therefore only ever show for a ONE-game category (the per-game
  // layout), read from the same derived identity (categoryMembers).
  const games = await categoryGames(categoryId);
  if (usesGameLevel(games)) {
    await renderGameList(ctx, categoryId, 0, games);
    return;
  }
  const members = await categoryMembers(categoryId);

  // Guaranteed non-null: the branch above already returned for every other
  // value, so `category.group` here is exactly CategoryGroup.GAME_TOPUP.
  const group = category.group;
  // Defaults to the category picker (today's behavior for the normal "cat"
  // callback route) — but browseCategoriesInGroup's own 1-category auto-skip
  // passes the group picker's target instead, since its category picker was
  // never shown. When the caller omits backTarget entirely — both the "cat"
  // AND "gvars" callback routes do this, the latter being the region
  // picker's own Back button re-entering here — recompute fresh whether this
  // group's category picker would itself be skipped today (mirrors
  // handleBackButton's own Task-3 fix above): don't trust which path
  // originally got us here, recheck reality.
  const effectiveBackTarget = backTarget ?? (await categoryLevelBackTarget(group));
  // Derived editions (a country in gameVariant is a REGION, never an edition).
  const variants = memberVariants(members);
  const unvariantedCount = members.filter((member) => member.edition === null).length;

  // A genuinely MIXED category — at least one catalog-eligible product carries
  // a gameVariant AND at least one doesn't. A variant picker (or the
  // single-variant auto-resolve) would filter the flat list down to the
  // picked value and hide every unlabelled product. Show one flat list of
  // everything instead, exactly like a non-GAME_TOPUP category, and skip the
  // variant/region dimension. `variants.length > 0` is required so a
  // variant-less category that still has a region picker (listCategoryGameRegions
  // supports gameVariant: null) keeps falling through to enterGameVariant
  // below and renders its region step.
  if (variants.length > 0 && unvariantedCount > 0) {
    delete sc(ctx).resolvedGameVariant;
    delete sc(ctx).resolvedGameRegion;
    delete sc(ctx).gameVariantEmoji;
    delete sc(ctx).gameVariantEntries;
    delete sc(ctx).gameRegionEntries;
    sc(ctx).gameVariantDimensionSkipped = true;
    delete sc(ctx).gameRegionDimensionSkipped;
    await browseProductsFlat(ctx, 0);
    return;
  }
  delete sc(ctx).gameVariantDimensionSkipped;
  delete sc(ctx).gameRegionDimensionSkipped;

  if (variants.length > 1) {
    // Inline-only picker: the snapshot serves the inline tap (gvar:<cat>:<i>)
    // and activeNumberedScreen records which screen is showing (typed Back /
    // the typed-digit reply). No digit keyboard, no companion message.
    sc(ctx).gameVariantEntries = variants;
    sc(ctx).activeNumberedScreen = "gameVariant";
    delete sc(ctx).browseEntries;
    delete sc(ctx).gameRegionEntries;
    sc(ctx).shownPickers = { categoryId, variant: true, region: false };
    // Back goes UP to the category picker (Finding I2/3 of the final-review)
    // — `cb("browse", "cat", categoryId)` would just re-render this SAME
    // variant picker, a no-op loop, since this category has >1 variant.
    await smartEdit(
      ctx,
      t(ctx, "browse.choose_variant") + `\n${t(ctx, "hint.variant")}`,
      ckb.gameVariantPickerKb(variants, categoryId, effectiveBackTarget, ctx.session.lang),
    );
    markCatalogScreen(ctx);
    return;
  }
  // Variant step auto-skipped (0/1 distinct variant) — no picker was shown,
  // so if the region step DOES render, its own Back must skip straight to
  // the category picker, not re-render this same (skipped) step.
  await enterGameVariant(ctx, categoryId, variants[0]?.label ?? null, variants[0]?.emoji ?? null, effectiveBackTarget, { variantShown: false });
}

/** Index-resolution for the variant picker — resolves the index tapped on
 * the inline picker (`gvar:<cat>:<i>`) against the gameVariantEntries snapshot
 * taken when that picker was rendered, then continues into the region step.
 * Returns false when the index doesn't match a snapshotted entry (stale
 * screen); pickGameVariant answers that with a toast. A typed digit never
 * reaches this (the pickers are inline-only, see handleProductNumber). */
async function resolveGameVariantByIndex(ctx: MyContext, categoryId: number, idx: number): Promise<boolean> {
  const entry = sc(ctx).gameVariantEntries?.[idx];
  if (!entry) return false;
  // A real variant picker WAS shown for this tap — the region step's own Back
  // (if it renders) should re-open it.
  await enterGameVariant(ctx, categoryId, entry.label, entry.emoji, ckb.cb("browse", "gvars", categoryId), { variantShown: true });
  return true;
}

/** A customer tapped one entry on the variant picker rendered by
 * browseCategoryEntry — resolve the tapped index against the snapshot taken
 * when that picker was rendered (mirrors handleProductNumber's
 * browseEntries pattern), then continue into the region step. */
export async function pickGameVariant(ctx: MyContext, categoryId: number, idx: number): Promise<void> {
  if (!(await resolveGameVariantByIndex(ctx, categoryId, idx))) {
    await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
  }
}

/** Shared by browseCategoryEntry's single-variant skip and pickGameVariant's
 * explicit tap: record the resolved variant, then render the region picker
 * or skip it the same way.
 *
 * `regionBackTarget` is the callback_data the REGION picker's Back button
 * should carry if it ends up rendering — computed by the caller, since only
 * the caller knows whether a real variant picker was actually shown for this
 * navigation (Finding I2/3 of the final-review): `browseCategoryEntry`'s
 * skip-path passes the category picker's target; `pickGameVariant` (a real
 * tap on a real picker) passes the variant picker's own target.
 *
 * `opts.variantShown` records whether that edition picker was really shown
 * (scratch.shownPickers, read by the list's Back).
 */
async function enterGameVariant(
  ctx: MyContext,
  categoryId: number,
  gameVariant: string | null,
  gameVariantEmoji: string | null,
  regionBackTarget: string,
  opts: { variantShown: boolean },
): Promise<void> {
  sc(ctx).shownPickers = { categoryId, variant: opts.variantShown, region: false };
  delete sc(ctx).productId;
  delete sc(ctx).variantId;
  delete sc(ctx).skippedListProductId;
  sc(ctx).resolvedGameVariant = gameVariant;
  // Every path here (browseCategoryEntry's pure-category tail, pickGameVariant
  // on a real picker tap) is by definition NOT the mixed-skip path — clear the
  // flag so it can't linger from an earlier category this session.
  delete sc(ctx).gameVariantDimensionSkipped;
  delete sc(ctx).gameRegionDimensionSkipped;
  sc(ctx).gameVariantEmoji = gameVariantEmoji;

  const { regions, regionlessCount } = memberRegions(await categoryMembers(categoryId), gameVariant);
  // A MIXED region scope — some eligible products carry a gameRegion and some
  // don't. A region picker (or the single-region auto-apply) would hide every
  // region-less product, so skip the region level: no picker, and the list
  // keeps the variant filter only. `regions.length > 0` keeps a scope with no
  // regions at all on the unchanged path below.
  if (regions.length > 0 && regionlessCount > 0) {
    sc(ctx).gameRegionDimensionSkipped = true;
    delete sc(ctx).resolvedGameRegion;
    delete sc(ctx).gameRegionEntries;
    sc(ctx).categoryId = categoryId;
    await browseProductsFlat(ctx, 0);
    return;
  }
  delete sc(ctx).gameRegionDimensionSkipped;
  if (regions.length > 1) {
    // Inline-only picker, like the edition picker above: snapshot for the
    // inline tap (greg:<cat>:<i>), no digit keyboard, no companion message.
    sc(ctx).gameRegionEntries = regions;
    sc(ctx).activeNumberedScreen = "gameRegion";
    delete sc(ctx).browseEntries;
    delete sc(ctx).gameVariantEntries;
    sc(ctx).shownPickers = { categoryId, variant: opts.variantShown, region: true };
    await smartEdit(ctx, t(ctx, "browse.choose_region") + `\n${t(ctx, "hint.region")}`, ckb.gameRegionPickerKb(regions, categoryId, regionBackTarget, ctx.session.lang));
    markCatalogScreen(ctx);
    return;
  }
  await enterGameRegion(ctx, categoryId, gameVariant, regions[0] ?? null);
}

/** Index-resolution for the region picker — same pattern as
 * resolveGameVariantByIndex, resolving the inline tap (`greg:<cat>:<i>`)
 * against the gameRegionEntries snapshot. Returns false on a stale index —
 * region strings can legitimately be "" so the entry is checked with
 * `=== undefined`, not falsy. */
async function resolveGameRegionByIndex(ctx: MyContext, categoryId: number, idx: number): Promise<boolean> {
  const region = sc(ctx).gameRegionEntries?.[idx];
  if (region === undefined) return false;
  await enterGameRegion(ctx, categoryId, sc(ctx).resolvedGameVariant ?? null, region);
  return true;
}

/** A customer tapped one entry on the region picker rendered by
 * enterGameVariant — same stale-index guard as pickGameVariant. */
export async function pickGameRegion(ctx: MyContext, categoryId: number, idx: number): Promise<void> {
  if (!(await resolveGameRegionByIndex(ctx, categoryId, idx))) {
    await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
  }
}

/** Shared by enterGameVariant's single-region skip and pickGameRegion's
 * explicit tap: record the resolved region, then either collapse straight
 * to the single matching product's detail (mirrors browseProduct's own
 * single-denomination collapse) or fall into the scoped flat list. */
async function enterGameRegion(
  ctx: MyContext,
  categoryId: number,
  gameVariant: string | null,
  gameRegion: string | null,
): Promise<void> {
  sc(ctx).resolvedGameRegion = gameRegion;
  // Finding I5 (final-review): the variant/region navigation chain threads
  // `categoryId` from the TAPPED CALLBACK, not from scratch — but
  // `browseProductsFlat` (the fallback below, when more than one product
  // matches) reads `sc(ctx).categoryId`. Without this sync, a stale
  // cross-category tap could make the single-product collapse check above
  // use one category while the rendered fallback list shows a different
  // one's products. This is the single place every call chain
  // (pickGameVariant/pickGameRegion, and browseCategoryEntry's own skip
  // paths) funnels through before falling through to browseProductsFlat, so
  // syncing it here (once) covers every caller.
  sc(ctx).categoryId = categoryId;
  const products = memberProducts(await categoryMembers(categoryId), { gameVariant, gameRegion });
  if (products.length === 1) {
    // The one-line list is skipped, so the product's Back must skip it too
    // (productBackTarget → the picker the buyer really came from).
    sc(ctx).skippedListProductId = products[0]!.id;
    await browseProduct(ctx, products[0]!.id);
    return;
  }
  await browseProductsFlat(ctx, 0);
}

// ---------------------------------------------------------------------------
// Game level — a Game Top-up category holding several games
// ---------------------------------------------------------------------------
//
// Category → GAME LIST (one button per game) → the game's edition picker (≥2
// editions) → its region picker (≥2 regions, within the edition) → the pack
// picker of the one matching product, or an inline list when several remain.
// Games, editions and regions come only from deriveGameIdentity (via
// groupProductsByGame / gameScopePickers): an explicit gameVariant/gameRegion
// wins, legacy rows (region in gameVariant or the name, gameRegion NULL)
// derive theirs — no data write. Every index button resolves against the
// snapshot of the screen it was on (scratch.gamePicker) AND a fresh catalog
// read; an old, repeated or moved-on tap is a stale screen (toast only).

type CatalogRow = Awaited<ReturnType<typeof listCatalogProducts>>[number];
type CategoryGame = GameGroup<CatalogRow>;
type GameScope = NonNullable<BrowseScratch["gameScope"]>;

/** The category's catalog-eligible products grouped into games, freshly read. */
async function categoryGames(categoryId: number): Promise<CategoryGame[]> {
  return groupProductsByGame(await listCatalogProducts(prisma, "bot", categoryId));
}

/** One game of the category by its key, freshly read (undefined once it is gone). */
async function openGame(categoryId: number, gameKey: string): Promise<CategoryGame | undefined> {
  return (await categoryGames(categoryId)).find((game) => game.gameKey === gameKey);
}

/**
 * Whether a Game Top-up category gets the game level: it holds at least two
 * games and any of them has something to pick inside it (several products,
 * or a derived edition / region). Otherwise the category-level path runs,
 * which then only ever shows pickers for a ONE-game category: with two or
 * more games and nothing to pick, it is the plain product list — already one
 * button per game, and a game's one product opens its pack picker.
 */
function usesGameLevel(games: readonly CategoryGame[]): boolean {
  if (games.length < 2) return false;
  if (games.some((game) => game.members.length >= 2)) return true;
  // Every game is one product. Name-derived games are real only for imported
  // products (the Digiflazz brand IS the game); an admin-named product line
  // ("GI Asia 00", "FF P01") in a per-game category is not a game of its own.
  const members = games.flatMap((game) => game.members);
  return members.every((member) => !!member.product.digiflazzBrand?.trim())
    && members.some((member) => member.edition !== null || member.region !== null);
}

/**
 * The category's products with their derived edition / region for the
 * CATEGORY-level pickers (a one-game category, or one with nothing to pick
 * per game): the whole category is one scope, so the base marker "Umum" is
 * dropped only when it is the category's sole edition, and a country in
 * gameVariant / an old stored label ("🇵🇭 Filipina") reads as the canonical
 * region (deriveGameIdentity). Freshly read.
 */
async function categoryMembers(categoryId: number): Promise<GameGroupMember<CatalogRow>[]> {
  const products = await listCatalogProducts(prisma, "bot", categoryId);
  // Category-aware identities: a bare trailing region word is trusted only when shared (deriveGameIdentities).
  const identityOf = new Map(deriveGameIdentities(products).map((identity, index) => [products[index]!.id, identity] as const));
  const derived = groupProductsByGame(products)
    .flatMap((game) => game.members)
    .map((member) => ({
      member,
      // Only an imported product's variant can be a Digiflazz country type; an
      // admin-made product's gameVariant is its edition as typed ("Global"
      // edition), and its gameRegion still reads canonically.
      identity: member.product.digiflazzBrand?.trim()
        ? identityOf.get(member.product.id)!
        : { edition: member.product.gameVariant?.trim() || null, region: canonicalGameRegion(member.product.gameRegion) },
    }));
  const editions = new Set(derived.flatMap(({ identity }) => (identity.edition === null ? [] : [identity.edition])));
  const soleBase = editions.size === 1 && isBaseEdition([...editions][0]);
  return derived.map(({ member, identity }) => ({
    product: member.product,
    edition: soleBase ? null : identity.edition,
    region: identity.region,
  }));
}

/** The category-level edition options from the derived editions, in member
 * order; the emoji is the first such product's own (as listCategoryGameVariants did). */
function memberVariants(members: readonly GameGroupMember<CatalogRow>[]): { label: string; emoji: string | null }[] {
  const out: { label: string; emoji: string | null }[] = [];
  for (const member of members) {
    if (member.edition === null || out.some((option) => option.label === member.edition)) continue;
    out.push({ label: member.edition, emoji: member.product.gameVariant === member.edition ? member.product.gameVariantEmoji : null });
  }
  return out;
}

/** The derived regions inside one edition (null = no edition) and how many of its members have none. */
function memberRegions(members: readonly GameGroupMember<CatalogRow>[], edition: string | null): { regions: string[]; regionlessCount: number } {
  const scoped = members.filter((member) => member.edition === edition);
  const regions: string[] = [];
  for (const member of scoped) if (member.region !== null && !regions.includes(member.region)) regions.push(member.region);
  return { regions, regionlessCount: scoped.filter((member) => member.region === null).length };
}

/** Members' products matching a derived filter; a key that is absent is not filtered (listCatalogProducts' contract). */
function memberProducts(members: readonly GameGroupMember<CatalogRow>[], filter: { gameVariant?: string | null; gameRegion?: string | null }): CatalogRow[] {
  return members
    .filter((member) => (!("gameVariant" in filter) || member.edition === (filter.gameVariant ?? null))
      && (!("gameRegion" in filter) || member.region === (filter.gameRegion ?? null)))
    .map((member) => member.product);
}

/** Forget the game scope and the game screen snapshot (every entry above the game level). */
function forgetGameLevel(ctx: MyContext): void {
  delete sc(ctx).gameScope;
  delete sc(ctx).gamePicker;
  delete sc(ctx).gameListPage;
}

/** The open game's members inside the picked edition / region (absent = not filtered). */
function scopedMembers(game: CategoryGame, scope: GameScope): GameGroupMember<CatalogRow>[] {
  return game.members.filter((member) =>
    (scope.edition === undefined || member.edition === scope.edition) && (scope.region === undefined || member.region === scope.region));
}

/** The products of the open game scope, freshly read ([] once the game is gone). */
async function gameScopeProducts(categoryId: number, scope: GameScope): Promise<CatalogRow[]> {
  const game = await openGame(categoryId, scope.gameKey);
  return game ? scopedMembers(game, scope).map((member) => member.product) : [];
}

/** A tap that no longer matches the screen it was on: toast, nothing rendered. */
async function answerStaleScreen(ctx: MyContext): Promise<void> {
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
}

/** No product is open any more (a game-level picker is showing). */
function closeOpenProduct(ctx: MyContext): void {
  delete sc(ctx).productId;
  delete sc(ctx).productPage;
  delete sc(ctx).variantId;
  delete sc(ctx).skippedListProductId;
}

/**
 * `browse:games:<categoryId>:<page>` — the game list; also the Back target of
 * a game's pickers / pack picker. A category that no longer holds several
 * games (or is gone) re-enters the category instead.
 */
export async function browseGameList(ctx: MyContext, categoryId: number, page = 0): Promise<void> {
  const category = Number.isInteger(categoryId) ? await getCategory(prisma, categoryId) : null;
  if (!category || !category.isActive || category.group !== CategoryGroup.GAME_TOPUP || !(await isServiceActive(prisma, category.group, "bot"))) {
    if (category) await browseCategoryEntry(ctx, categoryId);
    else await browseGroups(ctx);
    return;
  }
  sc(ctx).group = category.group;
  const games = await categoryGames(categoryId);
  if (!usesGameLevel(games)) {
    await browseCategoryEntry(ctx, categoryId);
    return;
  }
  await renderGameList(ctx, categoryId, Number.isFinite(page) ? page : 0, games);
}

/** Render the game list page: every game named in full with its From price
 * (lowest priced pack over the game's products), one inline button per game,
 * Prev / page / Next, Back to the category level. Under the shop banner like
 * the product list; it replaces (deletes) the tapped text bubble. */
async function renderGameList(ctx: MyContext, categoryId: number, requestedPage: number, games: CategoryGame[]): Promise<void> {
  const lang = ctx.session.lang;
  // Back from a one-product game's photo detail lands here: drop that photo.
  await dropProductPhoto(ctx);
  const s = sc(ctx);
  s.categoryId = categoryId;
  s.group = CategoryGroup.GAME_TOPUP;
  closeOpenProduct(ctx);
  delete s.browseOrigin;
  delete s.page;
  delete s.browseEntries;
  delete s.activeNumberedScreen;
  delete s.gameVariantEntries;
  delete s.gameRegionEntries;
  delete s.resolvedGameVariant;
  delete s.resolvedGameRegion;
  delete s.gameVariantEmoji;
  delete s.gameVariantDimensionSkipped;
  delete s.gameRegionDimensionSkipped;
  delete s.shownPickers;
  delete s.gameScope;

  const totalPages = Math.max(1, Math.ceil(games.length / PAGE_SIZE));
  const page = Math.max(0, Math.min(Math.trunc(requestedPage), totalPages - 1));
  const pageGames = games.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  s.gamePicker = { kind: "games", categoryId, entries: games.map((game) => game.gameKey) };
  s.gameListPage = page;
  ctx.session.state = BotState.PRODUCT_LIST;

  const prices = ctxPriceFormatter(ctx, await getCanonicalRateContext(prisma).then((r) => (r.rate ? new Decimal(r.rate) : null)));
  const isReseller = ctx.session.dbUser?.role === UserRole.RESELLER;
  let renderedFrom = false;
  const lines = pageGames.map((game) => {
    const line = `• ${esc(game.gameName)}`;
    // Same rule as the product list's From: the cheapest active priced pack, stock ignored.
    const unitPrices = game.members
      .flatMap((member) => member.product.denominations.map((d) => effectiveUnitPrice(d, isReseller)))
      .filter((unit) => unit.gt(0));
    if (!unitPrices.length) return line;
    renderedFrom = true;
    return `${line} — ${t(ctx, "browse.product_from_price", { price: prices.price(Decimal.min(...unitPrices)) })}`;
  });
  const text = t(ctx, "browse.game_list", { page: page + 1, total: totalPages, items: lines.join("\n") })
    + (renderedFrom ? prices.rateNotice(lang) : "")
    + `\n${t(ctx, "hint.game_list")}`;
  const keyboard = ckb.gameListKb(
    pageGames.map((game, i) => ({ name: game.gameName, index: page * PAGE_SIZE + i })),
    categoryId,
    page,
    totalPages,
    lang,
    await categoryLevelBackTarget(CategoryGroup.GAME_TOPUP),
  );
  await renderMenuBanner(ctx, text, keyboard, { replaceTapped: true });
  markCatalogScreen(ctx);
}

/** `browse:game:<categoryId>:<index>` — a game tapped on the game list. */
export async function pickGame(ctx: MyContext, categoryId: number, idx: number): Promise<void> {
  const snap = sc(ctx).gamePicker;
  const gameKey = snap?.kind === "games" && snap.categoryId === categoryId ? snap.entries[idx] : undefined;
  const game = gameKey === undefined ? undefined : await openGame(categoryId, gameKey);
  if (!game) {
    await answerStaleScreen(ctx);
    return;
  }
  sc(ctx).gameScope = { categoryId, gameKey: game.gameKey, editionShown: false, regionShown: false };
  const pickers = gameScopePickers(game.members);
  if (pickers.showEditionPicker) {
    await renderGameEditionPicker(ctx, categoryId, game, pickers.editions);
    return;
  }
  await enterGameEdition(ctx, categoryId, game);
}

/** One game's edition picker (`browse:ged:<cat>:<i>`); Back → the game list. */
async function renderGameEditionPicker(ctx: MyContext, categoryId: number, game: CategoryGame, editions: string[]): Promise<void> {
  const scope = sc(ctx).gameScope!;
  await dropProductPhoto(ctx);
  closeOpenProduct(ctx);
  scope.editionShown = true;
  scope.regionShown = false;
  delete scope.edition;
  delete scope.region;
  sc(ctx).gamePicker = { kind: "editions", categoryId, entries: editions };
  // The edition's emoji, when the admin set one on a product carrying exactly that edition.
  const options = editions.map((label) => ({
    label,
    emoji: game.members.find((member) => member.edition === label && member.product.gameVariant === label && member.product.gameVariantEmoji)?.product.gameVariantEmoji ?? null,
  }));
  await smartEdit(
    ctx,
    `${t(ctx, "browse.game_heading", { game: esc(game.gameName) })}\n${t(ctx, "browse.choose_variant")}\n${t(ctx, "hint.variant")}`,
    ckb.gameVariantPickerKb(options, categoryId, gameListTarget(ctx, categoryId), ctx.session.lang, "ged"),
    { replaceTapped: true },
  );
  markCatalogScreen(ctx);
}

/** The edition is settled (picked, or that level skipped): the game's region picker, or its products. */
async function enterGameEdition(ctx: MyContext, categoryId: number, game: CategoryGame): Promise<void> {
  const scope = sc(ctx).gameScope!;
  const pickers = gameScopePickers(game.members, scope.edition);
  if (pickers.showRegionPicker) {
    await renderGameRegionPicker(ctx, categoryId, game, pickers.regions);
    return;
  }
  // 0 or 1 region, or a mixed scope: no region filter, no picker.
  scope.regionShown = false;
  delete scope.region;
  await enterGameProducts(ctx, categoryId, game);
}

/** One game's region picker (`browse:grg:<cat>:<i>`), scoped to the picked
 * edition; Back → that edition picker when shown, else the game list. */
async function renderGameRegionPicker(ctx: MyContext, categoryId: number, game: CategoryGame, regions: string[]): Promise<void> {
  const scope = sc(ctx).gameScope!;
  await dropProductPhoto(ctx);
  closeOpenProduct(ctx);
  scope.regionShown = true;
  delete scope.region;
  sc(ctx).gamePicker = { kind: "regions", categoryId, entries: regions };
  const heading = scope.edition !== undefined ? `${game.gameName} · ${scope.edition}` : game.gameName;
  await smartEdit(
    ctx,
    `${t(ctx, "browse.game_heading", { game: esc(heading) })}\n${t(ctx, "browse.choose_region")}\n${t(ctx, "hint.region")}`,
    ckb.gameRegionPickerKb(regions, categoryId, gameRegionPickerBackTarget(ctx, categoryId), ctx.session.lang, "grg"),
    { replaceTapped: true },
  );
  markCatalogScreen(ctx);
}

/** The edition and region are settled: the one matching product's pack picker
 * (its one-line list is skipped, and so is its Back), else an inline list. */
async function enterGameProducts(ctx: MyContext, categoryId: number, game: CategoryGame): Promise<void> {
  const members = scopedMembers(game, sc(ctx).gameScope!);
  delete sc(ctx).gamePicker;
  sc(ctx).categoryId = categoryId;
  if (members.length === 1) {
    const productId = members[0]!.product.id;
    sc(ctx).skippedListProductId = productId;
    await browseProduct(ctx, productId);
    return;
  }
  await browseProductsFlat(ctx, 0);
}

/** `browse:ged:<categoryId>:<index>` — an edition tapped on a game's edition picker. */
export async function pickGameEdition(ctx: MyContext, categoryId: number, idx: number): Promise<void> {
  const snap = sc(ctx).gamePicker;
  const scope = gameScopeFor(ctx, categoryId);
  const edition = scope && snap?.kind === "editions" && snap.categoryId === categoryId ? snap.entries[idx] : undefined;
  const game = edition === undefined ? undefined : await openGame(categoryId, scope!.gameKey);
  if (!game || !game.members.some((member) => member.edition === edition)) {
    await answerStaleScreen(ctx);
    return;
  }
  scope!.edition = edition;
  scope!.editionShown = true;
  await enterGameEdition(ctx, categoryId, game);
}

/** `browse:grg:<categoryId>:<index>` — a region tapped on a game's region picker. */
export async function pickGameScopeRegion(ctx: MyContext, categoryId: number, idx: number): Promise<void> {
  const snap = sc(ctx).gamePicker;
  const scope = gameScopeFor(ctx, categoryId);
  const region = scope && snap?.kind === "regions" && snap.categoryId === categoryId ? snap.entries[idx] : undefined;
  const game = region === undefined ? undefined : await openGame(categoryId, scope!.gameKey);
  if (!game || !scopedMembers(game, { ...scope!, region }).length) {
    await answerStaleScreen(ctx);
    return;
  }
  scope!.region = region;
  scope!.regionShown = true;
  await enterGameProducts(ctx, categoryId, game);
}

/** `browse:geds:<categoryId>` — Back to the open game's edition picker (shown
 * for this scope); when the catalog no longer needs it, Back steps over it to
 * the game list. A tap from another scope is a stale screen. */
export async function backToGameEditionPicker(ctx: MyContext, categoryId: number): Promise<void> {
  const scope = Number.isInteger(categoryId) && sc(ctx).categoryId === categoryId ? gameScopeFor(ctx, categoryId) : undefined;
  if (!scope?.editionShown) {
    if (ctx.callbackQuery) await answerStaleScreen(ctx);
    else await navigateBack(ctx, await listBackTarget(ctx));
    return;
  }
  const game = await openGame(categoryId, scope.gameKey);
  const pickers = game ? gameScopePickers(game.members) : undefined;
  if (!game || !pickers?.showEditionPicker) {
    await browseGameList(ctx, categoryId, sc(ctx).gameListPage ?? 0);
    return;
  }
  await renderGameEditionPicker(ctx, categoryId, game, pickers.editions);
}

/** `browse:grgs:<categoryId>` — Back to the open game's region picker (shown
 * for this scope), keeping the picked edition; steps over it when the catalog
 * no longer needs it. A tap from another scope is a stale screen. */
export async function backToGameRegionPicker(ctx: MyContext, categoryId: number): Promise<void> {
  const scope = Number.isInteger(categoryId) && sc(ctx).categoryId === categoryId ? gameScopeFor(ctx, categoryId) : undefined;
  if (!scope?.regionShown) {
    if (ctx.callbackQuery) await answerStaleScreen(ctx);
    else await navigateBack(ctx, await listBackTarget(ctx));
    return;
  }
  const game = await openGame(categoryId, scope.gameKey);
  const pickers = game ? gameScopePickers(game.members, scope.edition) : undefined;
  if (!game || !pickers?.showRegionPicker) {
    scope.regionShown = false;
    await navigateBack(ctx, gameRegionPickerBackTarget(ctx, categoryId));
    return;
  }
  await renderGameRegionPicker(ctx, categoryId, game, pickers.regions);
}

/**
 * Re-enter the browse flow at whatever depth the session was last left at —
 * the category-scoped list if one was active, else the group picker. Used by
 * the "prods"/refresh-style re-entry points that used to always land on the
 * flat cross-category list. A game-level category with no game open resumes
 * at its game list.
 */
export async function browseResume(ctx: MyContext): Promise<void> {
  const categoryId = sc(ctx).categoryId;
  if (categoryId != null) {
    if (sc(ctx).group === CategoryGroup.GAME_TOPUP && !gameScopeFor(ctx, categoryId)) {
      const games = await categoryGames(categoryId);
      if (usesGameLevel(games)) {
        await renderGameList(ctx, categoryId, sc(ctx).gameListPage ?? 0, games);
        return;
      }
    }
    await browseProductsFlat(ctx, sc(ctx).page ?? 0);
    return;
  }
  if (sc(ctx).group === CategoryGroup.PREMIUM_APPS) {
    await browseProductsFlat(ctx, sc(ctx).page ?? 0);
    return;
  }
  await browseGroups(ctx);
}

/** A Back tapped on a product's photo bubble that lands on a plain-text
 * screen: delete that (known obsolete) photo bubble and clear the anchor so
 * the render sends one fresh message instead of a text screen stuck under the
 * product photo. Never touches an order's transaction bubble; a failed delete
 * is ignored. */
async function dropTappedPhotoBubble(ctx: MyContext): Promise<void> {
  // A typed Back has no tapped bubble: it edits the menu bubble instead, and
  // a product photo there is replaced (not captioned) by this text screen.
  if (isTypedNavigation(ctx)) {
    preferTextAnchor(ctx);
    return;
  }
  // At most once per update: a Back render can pass through several screens'
  // entry points (category entry → product list) that each call this.
  if (tappedBubbleDeleted(ctx)) return;
  const chatId = ctx.chat?.id;
  const cqMsg = ctx.callbackQuery?.message;
  if (chatId !== undefined && cqMsg && "photo" in cqMsg && cqMsg.photo
    && !(await ownsTransactionMessageAt(prisma, chatId, cqMsg.message_id))) {
    // Marked before the delete: the render that follows never edits or
    // retires this bubble (it sends the one replacement directly).
    markTappedBubbleDeleted(ctx);
    try {
      await ctx.api.deleteMessage(chatId, cqMsg.message_id);
    } catch {
      /* gone/too old */
    }
    // Forget the menu bubble only when it was this photo: on a fast double tap
    // the first update already replaced it, and the replacement it tracked is
    // what this update's render must take over (and, for a catalog render,
    // delete — util/chat.ts), not leave behind as a second live bubble.
    if (ctx.session.menuMsgId === cqMsg.message_id) ctx.session.menuMsgId = undefined;
  }
}

/** Search results and Popular leave the catalog path: forget the product /
 * pack left open there (and the pickers recorded for it), so neither a typed
 * Back nor a later product opened from these screens resolves against it. */
function forgetCatalogPath(ctx: MyContext): void {
  delete sc(ctx).productId;
  delete sc(ctx).productPage;
  delete sc(ctx).variantId;
  delete sc(ctx).skippedListProductId;
  delete sc(ctx).shownPickers;
  delete sc(ctx).gameScope;
  delete sc(ctx).gamePicker;
}

/** dropTappedPhotoBubble for the picker screens (service / category / edition /
 * region pickers), only when the tap came from a product screen — a product
 * photo is obsolete once Back leaves it. Other photo bubbles (the banner) are
 * left to the screen's own render, as before. */
async function dropProductPhoto(ctx: MyContext): Promise<void> {
  if (sc(ctx).productId != null || sc(ctx).variantId != null) await dropTappedPhotoBubble(ctx);
}

export async function browseProductsFlat(ctx: MyContext, page = 0): Promise<void> {
  const lang = ctx.session.lang;

  // A product's own photo (browseProduct/browseDenomination) may still be
  // showing when Back lands here — this screen is always plain text, and
  // Telegram can't strip a photo via editMessageCaption (the stale photo
  // would stay stuck behind the "Product List" caption forever).
  await dropTappedPhotoBubble(ctx);
  // A catalog list: whatever product opens from here was not opened from
  // search/Popular, and this list is not skipped.
  delete sc(ctx).browseOrigin;
  delete sc(ctx).skippedListProductId;

  // Flat list of mid-tier Products (each with ≥1 active denomination), scoped
  // to the active Category (set by browseCategoryEntry) — no more mixing
  // every category's products into one list. No group/product collapse
  // within the category — every row is a Product.
  //
  // A Game Top Up category additionally scopes to whatever variant/region
  // browseCategoryEntry's picker flow resolved (undefined scratch fields
  // read back as `?? null`, matching listCatalogProducts's "no variant/
  // region dimension" filter value) — sc(ctx).group already carries the
  // active category's group (set alongside categoryId by every entry point
  // into this function), so no extra category query is needed here.
  //
  // Exception: a MIXED Game Top Up category (browseCategoryEntry set
  // gameVariantDimensionSkipped because some products carry a gameVariant
  // and some don't). There the picker flow never ran, so applying a
  // `{ gameVariant: null, gameRegion: null }` filter would hide every
  // labelled product — skip the filter entirely and show one flat list of
  // everything, exactly like a non-GAME_TOPUP category.
  const categoryId = sc(ctx).categoryId;
  const filter =
    sc(ctx).group === CategoryGroup.GAME_TOPUP && !sc(ctx).gameVariantDimensionSkipped
      ? {
          gameVariant: sc(ctx).resolvedGameVariant ?? null,
          // Mixed region scope: leave the gameRegion key out entirely (not
          // null) so region-less and labelled products are all listed.
          ...(sc(ctx).gameRegionDimensionSkipped ? {} : { gameRegion: sc(ctx).resolvedGameRegion ?? null }),
        }
      : undefined;
  // Finding I2 (final-review): captured BEFORE it's overwritten below (and
  // before the empty-products early return), so both this function's own
  // early return and its normal render path can tell whether a variant/
  // region picker was actually on screen a moment ago — a screen that never
  // touches browseEntries/activeNumberedScreen itself, so a leftover
  // "gameVariant"/"gameRegion" value here would otherwise survive into
  // whatever screen a typed digit is next checked against.
  const previousActiveScreen = sc(ctx).activeNumberedScreen;
  // The game level: the open game's products inside its picked edition /
  // region (derived identity, not the raw columns the filter above reads).
  const gameScope = categoryId != null ? gameScopeFor(ctx, categoryId) : undefined;
  // A list is showing now, not a game-level picker: an old picker tap is stale.
  delete sc(ctx).gamePicker;
  const products = gameScope
    ? await gameScopeProducts(categoryId!, gameScope)
    : categoryId == null && sc(ctx).group === CategoryGroup.PREMIUM_APPS
      ? await listCatalogProductsByGroup(prisma, CategoryGroup.PREMIUM_APPS, "bot")
      // A one-game Game Top-up category filters on the DERIVED edition / region
      // (the values its pickers offered), never on the raw columns.
      : filter && categoryId != null
        ? memberProducts(await categoryMembers(categoryId), filter)
        : await listCatalogProducts(prisma, "bot", categoryId, filter);
  if (!products.length) {
    // Finding I2 (final-review): a picker's activeNumberedScreen must not
    // survive into this empty-list screen either — an empty gameVariant/
    // gameRegion snapshot left in place would make a stray typed digit here
    // resolve against 0 entries ("Enter a number between 1 and 0") instead of
    // falling through to this screen's own (numberless) contract.
    delete sc(ctx).activeNumberedScreen;
    // The catalog may have become empty while the customer was viewing a
    // product. An explicit empty snapshot prevents a digit from falling back
    // to an older list (or to the legacy unscoped catalog lookup below).
    sc(ctx).browseEntries = [];
    delete sc(ctx).page;
    delete sc(ctx).productId;
    delete sc(ctx).variantId;
    delete sc(ctx).gameVariantEntries;
    delete sc(ctx).gameRegionEntries;
    await smartEdit(ctx, t(ctx, "browse.no_products"), await emptyListKb(ctx));
    markCatalogScreen(ctx);
    return;
  }

  const totalPages = Math.max(1, Math.ceil(products.length / PAGE_SIZE));
  page = Math.max(0, Math.min(page, totalPages - 1));
  const start = page * PAGE_SIZE;
  const pageProducts = products.slice(start, start + PAGE_SIZE);

  ctx.session.state = BotState.PRODUCT_LIST;
  sc(ctx).page = page;
  // How this scope's buyer picks a product (@app/core/services): a NUMBERED
  // list (Premium Apps) by typing / tapping its caption number; an INLINE list
  // (Game Top-up and every other service) by tapping its own inline button.
  // A legacy null group resolves to Premium Apps (numbered), as before.
  const numbered = usesNumberedSelection(sc(ctx).group);
  if (numbered) {
    sc(ctx).browseEntries = pageProducts.map((p) => p.id);
    sc(ctx).activeNumberedScreen = "products";
  } else {
    // Nothing for a typed digit to resolve against (handleProductNumber
    // answers it with "use the buttons" instead), and no picker is showing.
    delete sc(ctx).browseEntries;
    delete sc(ctx).activeNumberedScreen;
  }
  // A typed digit must resolve against THIS list now, not whatever a
  // variant/region picker last snapshotted — see
  // BrowseScratch.activeNumberedScreen.
  delete sc(ctx).gameVariantEntries;
  delete sc(ctx).gameRegionEntries;
  delete sc(ctx).productId;
  delete sc(ctx).variantId;

  // Selection is resolved against the browseEntries snapshot (see handleProductNumber).
  const isGameProduct = (p: (typeof pageProducts)[number]) => p.category.group === CategoryGroup.GAME_TOPUP;
  const hasGameProducts = pageProducts.some(isGameProduct);
  const allGameProducts = pageProducts.length > 0 && pageProducts.every(isGameProduct);
  // One rate lookup per render; every price string goes through the buyer's
  // language-aware formatter (never hand-formatted). Only Game Top-up rows get
  // From labels, and the hint needs every row on the page to be Game Top-up.
  const prices = hasGameProducts
    ? ctxPriceFormatter(ctx, await getCanonicalRateContext(prisma).then((r) => (r.rate ? new Decimal(r.rate) : null)))
    : null;
  const isReseller = ctx.session.dbUser?.role === UserRole.RESELLER;
  let renderedFrom = false;
  const itemLines = pageProducts.map((p, i) => {
    // An inline list names each product in full (its button may be shortened)
    // but carries no number: the buyer taps, never types.
    const line = numbered ? `${i + 1}. ${esc(p.name)}` : `• ${esc(p.name)}`;
    if (!prices || !isGameProduct(p)) return line;
    // Stock is intentionally ignored (same as the storefront cards): From is the
    // cheapest active priced pack, even if it is currently out of stock.
    const unitPrices = p.denominations.map((d) => effectiveUnitPrice(d, isReseller)).filter((price) => price.gt(0));
    if (!unitPrices.length) return line;
    renderedFrom = true;
    return `${line} — ${t(ctx, "browse.product_from_price", { price: prices.price(Decimal.min(...unitPrices)) })}`;
  });

  const text = t(ctx, numbered ? "browse.list_decorated" : "browse.list_inline", {
    page: page + 1,
    total: totalPages,
    items: itemLines.join("\n"),
  }) +
    // Same Rp fallback notice the SKU picker appends, only when a From was rendered.
    (renderedFrom && prices ? prices.rateNotice(lang) : "") +
    // The game-list hint only fits a page made up entirely of Game Top-up
    // products, and not the products of one game (the game is already picked).
    (allGameProducts && !gameScope ? `\n${t(ctx, "hint.game_list")}` : "");

  if (!numbered) {
    // INLINE list: one button per product (browse:pick:<id>), Prev/Next, then
    // the Back row (listBackTarget), always inline — a tap edits this bubble in
    // place, a typed entry ("Products", /listproduk) sends it as ONE message.
    // No digit reply keyboard and no companion message, ever: the bottom
    // keyboard stays whatever it was (mainPersistentKb, or a numbered one left
    // by a Premium visit until the next Home; a digit typed on it re-renders
    // this list in place with a "use the buttons" line — handleProductNumber).
    // A tapped text bubble this banner photo replaces is deleted, not left
    // behind keyboardless (anti-stacking, util/chat.ts replaceTapped).
    await renderMenuBanner(ctx, text, ckb.productListKb(pageProducts, page, totalPages, lang, await listBackTarget(ctx)), { replaceTapped: true });
    markCatalogScreen(ctx);
    return;
  }

  // NUMBERED list (Premium Apps) from here on, unchanged.
  // No per-product inline buttons: the user picks the number shown in the
  // caption (handleProductNumber resolves it against browseEntries), either
  // by typing it or by tapping it on the persistent keyboard below. Prev/Next
  // stay on the existing inline productsNavKb — reached only via that inline
  // tap (a callback), so it keeps editing the bubble in place. A fresh entry
  // (the typed "Products" label, a deep link, etc. — no callback) instead sets
  // the numbered persistent keyboard, sized to this page's product count so a
  // small catalog doesn't get padded with dead buttons; a reply keyboard can
  // only be set via a fresh send, which happens once per Browse entry, not on
  // every page turn. The banner (if set) rides on top as a photo+caption,
  // unless the list is too long.
  //
  // Finding I1 (final-review): a variant/region picker tap (pickGameVariant/
  // pickGameRegion) that lands here IS a callback — the picker's own bottom
  // keyboard (then a numbered keyboard sized to ITS OWN option count; the
  // pickers are inline-only now) was still showing, and Telegram can only
  // replace a ReplyKeyboardMarkup via a fresh send, not an edit.
  //
  // Finding (final-review round 2): the first fix for I1 made THIS list's own
  // message use `productsPersistentKb` (no Prev/Next) whenever it landed here
  // from a picker tap, so a >10-product variant/region-scoped list became
  // unreachable past page 1 — a real pagination regression. Fixed the same
  // way the variant/region pickers above already solve this exact problem
  // (enterGameVariant/enterGameRegion): the resized digit reply-keyboard is
  // sent as a SEPARATE companion message via `ctx.reply` (a fresh send can
  // always carry a new ReplyKeyboardMarkup), while the actual list message
  // keeps using the inline `productsNavKb` — so it stays tap-friendly and
  // keeps working Prev/Next AND the bottom digit keyboard ends up correctly
  // sized either way.
  //
  // Reported bug (post-merge): the resend only fired for
  // previousActiveScreen === "gameVariant"/"gameRegion", so any OTHER
  // callback-driven route into this same list — the ordinary group→category
  // picker chain (browseGroups/browseCategoriesInGroup, both inline/callback
  // and both clearing activeNumberedScreen entirely, per Finding I2) — left
  // whatever reply keyboard was showing before (Home's mainPersistentKb, most
  // commonly) stuck on screen, since the inline productsNavKb branch below
  // never touches the ReplyKeyboardMarkup at all. The real invariant is "the
  // bottom digit keyboard is stale unless the immediately-previous screen was
  // THIS SAME list" — which is exactly what "previousActiveScreen ===
  // 'products'" alone would mean (a genuine same-list Prev/Next page-turn
  // re-enters with the flag already set to "products" from the prior call,
  // since it's written unconditionally below on every render) — so the fix is
  // the inverse of that, not an allowlist of specific prior screens.
  const needsKeyboardResend = previousActiveScreen !== "products";
  // A typed Back edits the menu bubble like a tap edits its own: inline markup.
  const editsInPlace = !!ctx.callbackQuery || isTypedNavigation(ctx);
  if (needsKeyboardResend) {
    await sendNumberedKeyboard(ctx, ckb.productsPersistentKb(pageProducts.length, lang), isTypedNavigation(ctx));
  }
  // The list's Back, from listBackTarget: an inline Back row on every edited
  // list (single page too — an edited bubble carries it for free) and the
  // reply keyboard's Back key (handleBackButton).
  const replyMarkup = editsInPlace
    ? ckb.productsNavKb(page, totalPages, lang, await listBackTarget(ctx))
    : ckb.productsPersistentKb(pageProducts.length, lang);
  await renderMenuBanner(ctx, text, replyMarkup);
  markCatalogScreen(ctx);
}

/**
 * §5 — Produk Populer: top-10 best-selling mid-tier Products (by delivered
 * units), reached from Home. Reuses the Product List's BotState since it's a
 * picker-style list of Products, not a distinct nav state.
 */
export async function browsePopular(ctx: MyContext): Promise<void> {
  const lang = ctx.session.lang;
  ctx.session.state = BotState.PRODUCT_LIST;

  const rows = await soldCountsByProduct(prisma, "bot", 10);
  // Reached by Back from a product photo too (browse:popular) — a text screen.
  await dropTappedPhotoBubble(ctx);
  forgetCatalogPath(ctx);
  if (!rows.length) {
    delete sc(ctx).browseOrigin;
    await smartEdit(ctx, t(ctx, "browse.popular_empty"), ckb.backToMain(lang));
    return;
  }

  const itemLines = rows.map(
    (r, i) => `${i + 1}. ${esc(r.product.name)} — ${t(ctx, "browse.sold_count", { count: r.sold })}`,
  );
  const text = `${t(ctx, "browse.popular_title")}\n\n${itemLines.join("\n")}`;
  await smartEdit(ctx, text, ckb.popularKb(rows.map((r) => r.product), lang));
  // A product opened from here goes Back to this list (originBackTarget).
  sc(ctx).browseOrigin = { kind: "popular" };
}

export async function handleProductNumber(ctx: MyContext): Promise<void> {
  const lang = ctx.session.lang;
  const text = (ctx.message?.text ?? "").trim();

  // Resolve the tapped reply-keyboard label to a stable action, checking the
  // label set of every supported language (the keyboard is localized, so a
  // literal English compare would miss Indonesian labels). null → not a button.
  const action = ckb.matchPersistentLabel(text);

  // Game Top Up search prompt ("Search again"): the next free text is the query.
  // A reply-keyboard label or a bare number (numbered-list input) is never the
  // query; those end the mode and fall through to their normal handling.
  if (sc(ctx).searchAwaiting) {
    delete sc(ctx).searchAwaiting;
    if (action === null && text !== "" && !/^\d{1,4}$/.test(text)) {
      await consumeInput(ctx);
      await runGameSearch(ctx, text);
      return;
    }
  }

  // Manual quantity input mode — only divert free text, never a menu button.
  const qtyDenomId = ctx.session.awaitingQtyDenomId;
  if (qtyDenomId != null && action === null) {
    await handleQtyTextInput(ctx, qtyDenomId, text);
    return;
  }

  if (action === "back") {
    await handleBackButton(ctx);
    return;
  }

  if (action !== null) {
    ctx.session.awaitingQtyDenomId = undefined;
    delete sc(ctx).productId;
    delete sc(ctx).variantId;
  }

  switch (action) {
    case "prev":
      return void (await browseProductsFlat(ctx, Math.max(0, (sc(ctx).page ?? 0) - 1)));
    case "next":
      return void (await browseProductsFlat(ctx, (sc(ctx).page ?? 0) + 1));
    case "browse":
      return void (await browseGroups(ctx));
    case "orders":
      return void (await listMyOrders(ctx));
    case "wallet":
      return void (await viewWallet(ctx));
    case "popular":
      return void (await browsePopular(ctx));
    case "help":
      return void (await showHelpCenter(ctx));
    case "referral":
      return void (await viewReferral(ctx));
    case "language":
      return void (await openLanguageMenu(ctx));
    case "faq":
      return void (await showFaq(ctx));
    case "terms":
      return void (await showTerms(ctx));
    case "tickets":
      return void (await listMyTickets(ctx));
    case "main":
      return void (await backToHome(ctx));
    case "support":
      // Support is entered via the conversation `hears` trigger in main.ts, not
      // here; if it ever reaches this handler, ignore it (no number selection).
      return;
  }

  // Number buttons — entry selection. Only short digit strings.
  if (!/^\d+$/.test(text) || text.length > 4) return;
  const idx = parseInt(text, 10);

  // An INLINE scope (Game Top-up, or any service that is not numbered —
  // @app/core/services usesNumberedSelection) has no numbers to type: its
  // lists and pickers are picked by inline tap only. A digit typed while one
  // of its catalog screens is showing (on a numbered keyboard left from a
  // Premium visit, or by hand) never navigates and never reaches the
  // numbered-list logic below (whose unscoped fallback would resolve against
  // the cross-group catalog). Edit first, like a typed Back: the same screen
  // is re-rendered into the bot-owned menu bubble, buttons kept, with the
  // "use the buttons" line on top, and the typed digit is deleted — no new
  // message, however many digits are typed. Off the catalog (Home, Orders,
  // Wallet…) the digit takes the path below exactly as before.
  if (sc(ctx).catalogScreen && !usesNumberedSelection(sc(ctx).group)) {
    editMenuOnTypedNavigation(ctx);
    noticeOnTypedNavigation(ctx, t(ctx, "browse.use_buttons"));
    await rerenderInlineScreen(ctx);
    await consumeInput(ctx);
    return;
  }

  // Resolve against the SNAPSHOT captured when the list was rendered, so a
  // catalog change between render and tap can't shift the numbering. Each entry
  // is a mid-tier Product id.
  let entries = sc(ctx).browseEntries;
  if (entries == null) {
    const all = await listCatalogProducts(prisma, "bot");
    const page = sc(ctx).page ?? 0;
    const startIdx = page * PAGE_SIZE;
    entries = all.slice(startIdx, startIdx + PAGE_SIZE).map((p) => p.id);
    sc(ctx).browseEntries = entries;
  }

  if (!entries.length) {
    await smartEdit(ctx, t(ctx, "browse.no_products"), await emptyListKb(ctx));
    markCatalogScreen(ctx);
    return;
  }

  if (idx < 1 || idx > entries.length) {
    await smartEdit(ctx, t(ctx, "browse.invalid_number", { max: entries.length }), ckb.backToMain(lang));
    return;
  }

  const productId = entries[idx - 1]!;
  logger.debug(`Customer selected product #${idx} (product ${productId}) by typing its list number`);
  await browseProduct(ctx, productId);
}

/** "🎮 Data needed at checkout: User ID, Server ID" for a Game Top Up SKU
 * set, or null when checkout won't run the nickname-check wizard for any of
 * them (see resolveGameInputFlags). */
async function gameInputHint(
  ctx: MyContext,
  denominations: Parameters<typeof resolveGameInputFlags>[0],
): Promise<string | null> {
  const flags = await resolveGameInputFlags(denominations);
  if (!flags) return null;
  return t(ctx, "browse.game_input_hint", { fields: gameInputFieldsLabel((key) => t(ctx, key), flags) });
}

/**
 * Tap a mid-tier Product → its Denomination picker. A Product with exactly ONE
 * active denomination collapses straight to that denomination's detail bubble
 * (skip a pointless 1-item picker, mirroring the old single-member group
 * collapse); ≥2 active denominations render the picker.
 */
export async function browseProduct(ctx: MyContext, productId: number, requestedPage = 0): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  // A pack picker (or detail) replaces any game-level picker: an old or
  // repeated tap on one is a stale screen from now on.
  delete sc(ctx).gamePicker;
  const product = await getCatalogProductWithDenominations(prisma, productId);
  const active = (product?.denominations ?? []).filter((d) => d.isActive);
  if (!product || !product.isActive || product.isArchived || !product.category.isActive || active.length === 0 || !(await isServiceActive(prisma, product.category.group as CategoryGroup | null, "bot"))) {
    await smartEdit(ctx, t(ctx, "browse.no_products"), ckb.backToMain(lang));
    return;
  }
  if (active.length === 1) {
    delete sc(ctx).productId;
    delete sc(ctx).productPage;
    await browseDenomination(ctx, active[0]!.id);
    return;
  }
  sc(ctx).productId = productId;
  delete sc(ctx).variantId;
  // Back to the search results / Popular list the product came from, else the
  // list (or the picker above a skipped one-product list).
  const pickerBack = await productBackTarget(ctx, productId);
  const rateContext = await getCanonicalRateContext(prisma);
  const prices = ctxPriceFormatter(ctx, rateContext.rate ? new Decimal(rateContext.rate) : null);
  const sold = await soldCountForProduct(prisma, productId);
  const isGame = product.category.group === CategoryGroup.GAME_TOPUP;
  const photoArg = productPhotoArg(product);
  const render = async (text: string, keyboard: ReturnType<typeof ckb.denominationPickerKb>) => {
    if (photoArg) {
      await renderMenu(ctx, text, keyboard, photoArg.photo, photoArg.needsCache ? cacheProductPhotoFileId(productId) : undefined);
    } else {
      await renderMenuBanner(ctx, text, keyboard);
    }
    markCatalogScreen(ctx);
  };

  if (!isGame) {
    // Premium Apps (and any null/unclassified group): the original per-plan body lines (price + stock) with
    // plan-name-only buttons. This picker has no pages, so drop any page index left over from a paged picker
    // so the detail's Back returns to this plain picker.
    delete sc(ctx).productPage;
    const isReseller = info.role === UserRole.RESELLER;
    const stocks = await availableStockCountsByDenomination(prisma, active.map((d) => d.id));
    const planLines: string[] = [];
    const buttonLabels = new Map<number, string | undefined>();
    for (const d of active) {
      const unitPrice = effectiveUnitPrice(d, isReseller);
      // A flash sale shows the old price struck through next to the new one, but only when this buyer is
      // actually paying the sale price — a reseller whose standing price still wins sees the plain line.
      const sale = flashPrice(d);
      const priceText = sale && unitPrice.equals(sale)
        ? t(ctx, "browse.flash_price", { old: prices.price(d.price), new: prices.price(unitPrice) })
        : prices.price(unitPrice);
      // Only a local-inventory SKU has a stock count (@app/core/productAvailability). A provider SKU
      // (e.g. auto + Digiflazz) shows no stock at all; a manual plan keeps its dash, not a "0".
      const source = fulfillmentSourceOf(d);
      if (source === "PROVIDER_API") {
        planLines.push(t(ctx, "browse.denomination_line_provider", { duration: esc(d.durationLabel || d.name), price: priceText }));
      } else {
        const stockDisplay = source === "INTERNAL_INVENTORY" ? (stocks.get(d.id) ?? 0) : "—";
        planLines.push(t(ctx, "browse.denomination_line", { duration: esc(d.durationLabel || d.name), price: priceText, stock: stockDisplay }));
      }
      // The original rule: a compact quantity button only when the admin set qtyValue + qtyUnit; otherwise the
      // picker falls back to the plan name (formatDenominationLabel).
      buttonLabels.set(d.id, d.qtyValue != null && d.qtyUnit
        ? gameTopUpDenomLabel(d, unitPrice, product.gameVariantEmoji ?? sc(ctx).gameVariantEmoji, prices)
        : undefined);
    }
    let text = t(ctx, "browse.choose_denomination", {
      name: esc(product.name),
      sold: t(ctx, "browse.sold_count", { count: sold }),
      plans: planLines.join("\n"),
    });
    // Every non-game picker includes legacy null-group Premium Apps. Package
    // terms belong on the selected denomination's detail, not this picker.
    // A USD buyer whose rate is unavailable saw Rp prices above — say so, once.
    text += prices.rateNotice(lang);
    await render(text, ckb.denominationPickerKb(active.map((d) => ({ ...d, buttonLabel: buttonLabels.get(d.id) })), productId, product.name, lang, pickerBack));
    return;
  }

  // Game Top Up keeps the canonical presenter; the stock read only feeds each SKU's availability flag.
  const gameStocks = await availableStockCountsByDenomination(prisma, active.map((d) => d.id));
  const products = active.map((d) => canonicalProduct({
    denomination: { ...d, createdAt: d.createdAt.toISOString() }, product, category: product.category,
    stockAvailable: hasSellableStock(d, gameStocks.get(d.id) ?? 0),
  }, { ...rateContext, effectivePriceIDR: effectiveUnitPrice(d, info.role === UserRole.RESELLER).toString(), preferredCurrency: parseDisplayCurrency(ctx.session.dbUser?.preferredCurrency) ?? "IDR", locale: lang }));
  noteUnknownUnits(products);
  const hint = await gameInputHint(ctx, active.map((d) => ({ ...d, product })));
  const title = t(ctx, "browse.choose_denomination_game", {
    name: "__CANONICAL_NAME__", sold: t(ctx, "browse.sold_count", { count: sold }), info: "", plans: "",
  }).replace(/<[^>]*>/g, "").replace("__CANONICAL_NAME__", product.name);
  const intro = [title, product.description, hint?.replace(/<[^>]*>/g, "")].filter(Boolean).join("\n\n");
  const { pages } = presentCanonicalCatalog(products, { locale: lang, intro });
  const pageIndex = Math.min(Math.max(0, Number.isFinite(requestedPage) ? Math.trunc(requestedPage) : 0), pages.length - 1);
  const page = pages[pageIndex]!;
  // The page ("1/2") is the indicator button between the arrows, not repeated in the body.
  const text = page.text + prices.rateNotice(lang) + `\n${t(ctx, "hint.packs")}`;
  // Remembered so the denomination detail's Back returns to this same page.
  sc(ctx).productPage = pageIndex;
  // The Game Top-up pack picker is a TEXT message (owner decision): no product
  // photo and no banner here — the product image shows only on the pack
  // detail. A tapped photo (banner list, product detail) is replaced by one
  // text message and deleted, never captioned (util/chat.ts textOnly).
  await smartEdit(ctx, text, ckb.canonicalDenominationPickerKb(page.rows, productId, lang, pageIndex, pages.length, pickerBack), { textOnly: true, replaceTapped: true });
  markCatalogScreen(ctx);
}

/**
 * Denomination detail bubble (the leaf SKU): Product / Plan / Price / Stock +
 * qty stepper + Buy + Back. Back returns to the parent Product's picker when we
 * came from one (`viewingProductId`), else to the flat product list. The `buy`,
 * `qty` and `restock` callbacks all key off the denomination id (= the SKU the
 * money/stock flow uses).
 */
export async function browseDenomination(
  ctx: MyContext,
  denominationId: number,
  qty = 1,
  opts?: {
    noticePrefix?: string;
    /** Typed input (manual quantity): edit the tracked menu bubble instead of sending a new one. */
    viaAnchor?: boolean;
  },
): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  let d: Awaited<ReturnType<typeof getDenominationWithProduct>>;
  let stock: number;
  let ratingStr: string;
  let sold: number;
  let tiers: Awaited<ReturnType<typeof getEffectiveTiers>>;
  try {
    d = await getDenominationWithProduct(prisma, denominationId);
    if (d === null || !d.isActive || !d.product.isActive || d.product.isArchived || !d.product.category.isActive || !(await isServiceActive(prisma, d.product.category.group as CategoryGroup | null, "bot"))) {
      logger.warn(`Denomination ${denominationId} not found — likely deleted/deactivated between render and tap, showing a try-again screen instead of a crash`);
      // Expected-but-rare (denomination deleted/deactivated between render and
      // tap) — transient copy, no ref. Forward action so it isn't a dead end.
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.try_again"), show_alert: true });
      else await smartEdit(ctx, t(ctx, "error.try_again"), ckb.backToMain(lang));
      return;
    }
    stock = await countAvailableStock(prisma, d.id);
    const { avg, count } = await productRating(prisma, d.id);
    ratingStr = avg ? `${avg.toFixed(1)}/5 (${count})` : "—";
    sold = await soldCountForDenomination(prisma, d.id);
    tiers = await getEffectiveTiers(prisma, d.id);
  } catch (err) {
    // Hard failure (unexpected DB error) — log under a ref and quote it so a
    // customer report maps to the stack trace (§8.6). Forward action (§8.7).
    const ref = logErrorRef(err, `browse_denomination: DB error for denomination_id=${denominationId}`);
    const text = t(ctx, "error.generic_ref", { ref });
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text, show_alert: true });
    else await smartEdit(ctx, text, ckb.backToMain(lang));
    return;
  }

  const isReseller = info.role === UserRole.RESELLER;
  // The quantity is the only thing a callback carries, and it can be forged or
  // stale (`v1:browse:refresh:<id>:<qty>`, an old stepper bubble): clamp it to
  // what this buyer can order right now, the same bound qtyChange applies —
  // local stock for a local-inventory SKU, MAX_CART_ORDER_UNITS otherwise.
  // Prices are never read from the callback; they are recomputed below.
  const maxQty = usesLocalInventory(d) ? stock : MAX_CART_ORDER_UNITS;
  qty = Number.isInteger(qty) ? Math.max(1, Math.min(qty, maxQty)) : 1;
  // One instant for the unit and the tiers, as createOrderDirect prices them.
  const pricedAt = new Date();
  const unit = effectiveUnitPrice(d, isReseller, pricedAt);
  const priceAt = (quantity: number) =>
    priceLineWithTiers({ denomination: d, quantity, isReseller, now: pricedAt, tiers });
  const priced = priceAt(qty);
  const tierApplies = tierDiscountApplies(priced);
  const rateContext = await getCanonicalRateContext(prisma);
  const rate = rateContext.rate ? new Decimal(rateContext.rate) : null;
  const prices = ctxPriceFormatter(ctx, rate);
  const canonical = canonicalProduct({ denomination: { ...d, createdAt: d.createdAt.toISOString() }, product: d.product, category: d.product.category, stockAvailable: hasSellableStock(d, stock) }, { ...rateContext, effectivePriceIDR: unit.toString(), preferredCurrency: parseDisplayCurrency(ctx.session.dbUser?.preferredCurrency) ?? "IDR", locale: lang });
  const plan = await boundedCanonicalName(canonical, (html) => ctx.api.sendMessage(ctx.chat!.id, html, { parse_mode: "HTML" }));
  const sale = flashPrice(d);
  const onSale = sale !== null && unit.equals(sale);

  // Stock rows only ever exist for local-inventory SKUs
  // (@app/core/productAvailability) — a manual SKU has none by design, so
  // this screen's own "In stock" line would otherwise read as sold out
  // directly beside the (correctly) purchasable Buy button below. `stock`
  // itself stays the raw count for denominationDetailKb's gating/stepper-bound
  // logic further down; only the displayed text changes. A provider SKU
  // (e.g. auto + Digiflazz) uses its own template below with no Stock or
  // Warranty line at all.
  const source = fulfillmentSourceOf(d);
  const stockDisplay = source === "INTERNAL_INVENTORY" ? stock : "—";

  // Price per unit at the selected quantity. A volume tier strikes through the
  // unit it discounts; with a flash sale too, the struck price is the list
  // price and the ⚡ stays, so both discounts read as one old → new pair.
  const priceText = tierApplies
    ? onSale
      ? t(ctx, "browse.flash_price", { old: prices.price(d.price), new: prices.price(priced.finalUnitPrice) })
      : t(ctx, "browse.tier_price", { old: canonical.formattedPrice, new: prices.price(priced.finalUnitPrice) })
    : onSale
      ? t(ctx, "browse.flash_price", { old: prices.price(d.price), new: canonical.formattedPrice })
      : canonical.formattedPrice;
  // Game Top Up SKUs (diamonds, UC, …) have no meaningful Duration/Type/
  // Warranty (those are Premium Apps account attributes) and no meaningful
  // stock line either (the one Premium Apps keeps is the one real, buyer-
  // meaningful local inventory count), so this compact variant of the
  // bubble keeps only Price/Sold/Rating. An as-yet-unclassified null-group
  // category is NOT included here (Finding I3, final-review, user decision)
  // — it mirrors `serviceForCategoryGroup(null)` in
  // packages/core/src/services.ts, which already treats null as
  // PREMIUM_APPS-equivalent, so it keeps the full Duration/Type/Warranty +
  // stock template like Premium Apps.
  const isGame = d.product.category.group === CategoryGroup.GAME_TOPUP;
  const head = isGame
    ? t(ctx, "browse.denomination_detail_game", {
        product: esc(d.product.name),
        plan: esc(plan),
        price: priceText,
        sold,
        rating: ratingStr,
      })
    : source === "PROVIDER_API"
    // A provider SKU outside GAME_TOPUP (Premium Apps or a null group):
    // keep the Premium plan wording but no Stock or Warranty line — the
    // supplier fulfils it, so neither is a real attribute of this SKU.
    ? t(ctx, "browse.denomination_detail_provider", {
        product: esc(d.product.name),
        plan: esc(plan),
        price: priceText,
        duration: esc(d.durationLabel.length > 1200 ? `#${d.id}` : d.durationLabel),
        type: d.type.toLowerCase(),
        sold,
        rating: ratingStr,
      })
    : t(ctx, "browse.denomination_detail", {
        product: esc(d.product.name),
        plan: esc(plan),
        price: priceText,
        duration: esc(d.durationLabel.length > 1200 ? `#${d.id}` : d.durationLabel),
        type: d.type.toLowerCase(),
        warranty: d.warrantyDays,
        stock: stockDisplay,
        sold,
        rating: ratingStr,
      });
  const tierText = tierSections({
    priced,
    tiers,
    isGame,
    maxQty,
    prices,
    tr: (key, args) => t(ctx, key, args),
    priceAt,
  });
  // Match the picker and service classification: legacy null-group categories
  // are Premium Apps too, so their terms belong to the chosen plan. Only game
  // top-ups share the parent product's description; empty plan terms stay empty.
  const description = (isGame ? d.product.description : d.description)?.trim();
  const descriptionText = (raw: string) => t(ctx, "browse.description", { description: esc(raw) });
  // Also reached directly via the single-denomination collapse, which skips
  // the picker's game-info block entirely — so show the game hint here too.
  const hint = isGame ? await gameInputHint(ctx, [d]) : null;
  // A photo bubble's caption is capped at MAX_CAPTION_LEN. When the full text
  // would not fit, these give way in this fixed order (dropRank): the
  // next-tier hint, the game input hint (asked for again at checkout), the
  // savings line (the struck price and the total still show it), the
  // description (shortened before it is dropped), then the flash countdown.
  // Price, quantity, tier, total and the product facts never drop.
  const sections: CaptionSection[] = [
    { text: head },
    {
      text: onSale
        ? t(ctx, "browse.flash_deal", { percent: activeFlashPercent(d)!.toString(), remaining: formatFlashRemaining(d.flashEndsAt!) })
        : "",
      dropRank: 5,
    },
    {
      text: tierText.summary,
      dropRank: 3,
      // Only the savings line gives way; quantity, tier and total stay.
      shrink: () => tierText.summaryCompact || null,
    },
    { text: tierText.nextTier, dropRank: 1 },
    {
      text: description ? descriptionText(description) : "",
      dropRank: 4,
      shrink: (budget) => {
        if (!description) return null;
        let cut = description.slice(0, Math.max(0, budget));
        while (cut.length > 0 && descriptionText(`${cut.trimEnd()}…`).length > budget) cut = cut.slice(0, -1);
        return cut.trim().length >= 20 ? descriptionText(`${cut.trimEnd()}…`) : null;
      },
    },
    { text: hint ?? "", dropRank: 2 },
  ];
  const prefix = opts?.noticePrefix ? opts.noticePrefix + "\n\n" : "";
  const suffix = prices.rateNotice(lang);
  const photoArg = productPhotoArg(d.product);
  // A caption either way: the product has a photo, or the tapped bubble is one
  // (smartEdit then edits its caption, which Telegram also caps).
  const tapped = ctx.callbackQuery?.message;
  const onPhoto = photoArg !== undefined || (tapped !== undefined && "photo" in tapped && !!tapped.photo);
  const captionText = prefix + fitSections(sections, MAX_CAPTION_LEN - prefix.length - suffix.length) + suffix;
  const fullText = prefix + fitSections(sections, Number.POSITIVE_INFINITY) + suffix;
  const text = onPhoto ? captionText : fullText;

  // Parent product for Back navigation: the picker we came from, or null when no
  // picker was shown (collapse / deep-link) so Back falls through to the flat
  // product list per denominationDetailKb's contract — never to a product that
  // would immediately re-collapse to this same detail.
  const parentProductId = sc(ctx).productId ?? null;
  const parentPage = parentProductId != null ? (sc(ctx).productPage ?? 0) : 0;
  // No parent picker: Back to the search results / Popular list it came from,
  // else the list (or the picker above a skipped one-product list).
  const fallbackBack = parentProductId != null ? ckb.cb("browse", "prods") : await productBackTarget(ctx, d.product.id);
  const keyboard = ckb.denominationDetailKb(d, stock, lang, qty, parentProductId, parentPage, fallbackBack);
  // An inline service's detail replaces (deletes) the tapped text pack picker
  // when it opens as a product photo; Premium Apps (numbered) is unchanged.
  const renderOpts = usesNumberedSelection(d.product.category.group) ? undefined : { replaceTapped: true };
  if (opts?.viaAnchor && !ctx.callbackQuery) {
    // Typed quantity: the prompt was drawn into the tracked bubble (photo or
    // text), so the priced detail goes back into that same bubble — an edit,
    // never a new message (menuAnchor/editAnchor edit a photo's caption).
    // Whether that bubble is a photo is decided by the bubble itself, not by
    // whether the product has a photo: a text anchor gets the full detail, a
    // photo anchor the caption-sized one.
    await menuAnchor(ctx, fullText, keyboard, { captionText });
  } else if (photoArg) {
    await renderMenu(
      ctx,
      text,
      keyboard,
      photoArg.photo,
      photoArg.needsCache ? cacheProductPhotoFileId(d.product.id) : undefined,
      renderOpts,
    );
  } else {
    await smartEdit(ctx, text, keyboard, renderOpts);
  }
  markCatalogScreen(ctx);
  ctx.session.state = BotState.PRODUCT_DETAIL;
  sc(ctx).variantId = denominationId;
  sc(ctx).quantity = qty;
}

// ---------------------------------------------------------------------------
// Manual quantity input
// ---------------------------------------------------------------------------

export async function qtyInputStart(ctx: MyContext, denominationId: number): Promise<void> {
  const lang = ctx.session.lang;
  const d = await getDenomination(prisma, denominationId);
  if (d === null) {
    await smartEdit(ctx, t(ctx, "error.try_again"), ckb.backToMain(lang));
    return;
  }
  // Stock rows only ever exist for local-inventory SKUs
  // (@app/core/productAvailability) — running this check for a provider
  // (e.g. auto + Digiflazz) or manual SKU would always see 0 available and
  // falsely reject the purchase before the qty prompt even opens. Cap the
  // effective max at MAX_CART_ORDER_UNITS instead, the same limit the
  // storefront's cart checkout applies to manual items.
  let effectiveMax = MAX_CART_ORDER_UNITS;
  if (usesLocalInventory(d)) {
    const stock = await countAvailableStock(prisma, d.id);
    if (stock <= 0) {
      if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "browse.out_of_stock"), show_alert: true });
      return;
    }
    effectiveMax = stock;
  }
  await smartEdit(ctx, t(ctx, "browse.qty_input_prompt", { max: effectiveMax }), ckb.qtyInputCancelKb(denominationId, lang));
  ctx.session.awaitingQtyDenomId = denominationId;
}

export async function qtyInputCancel(ctx: MyContext, denominationId: number): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  await browseDenomination(ctx, denominationId);
}

async function handleQtyTextInput(ctx: MyContext, denominationId: number, rawText: string): Promise<void> {
  await consumeInput(ctx);
  const lang = ctx.session.lang;
  const d = await getDenomination(prisma, denominationId);
  if (d === null) {
    ctx.session.awaitingQtyDenomId = undefined;
    await menuAnchor(ctx, t(ctx, "error.try_again"), ckb.backToMain(lang));
    return;
  }
  // Stock rows only ever exist for local-inventory SKUs — see the comment in
  // qtyInputStart. Provider and manual SKUs are capped at MAX_CART_ORDER_UNITS
  // instead of the always-zero stock count.
  const effectiveMax =
    usesLocalInventory(d) ? await countAvailableStock(prisma, d.id) : MAX_CART_ORDER_UNITS;

  const isValid = /^\d+$/.test(rawText) && parseInt(rawText, 10) >= 1;
  if (!isValid || parseInt(rawText, 10) > effectiveMax) {
    await menuAnchor(ctx, t(ctx, "browse.qty_input_invalid", { max: effectiveMax }), ckb.qtyInputCancelKb(denominationId, lang));
    ctx.session.awaitingQtyDenomId = denominationId;
    return;
  }

  ctx.session.awaitingQtyDenomId = undefined;
  await browseDenomination(ctx, denominationId, parseInt(rawText, 10), { viaAnchor: true });
}

export async function qtyChange(
  ctx: MyContext,
  denominationId: number,
  qty: number,
  action: string,
): Promise<void> {
  const d = await getDenomination(prisma, denominationId);
  if (d === null) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery();
    return;
  }
  // Stock rows only ever exist for local-inventory SKUs — see the comment in
  // qtyInputStart. Provider and manual SKUs are clamped against
  // MAX_CART_ORDER_UNITS instead of the always-zero stock count, which would
  // otherwise floor every such qty change back down to 1.
  const effectiveMax =
    usesLocalInventory(d) ? await countAvailableStock(prisma, d.id) : MAX_CART_ORDER_UNITS;
  const delta =
    action === "inc" ? 1 : action === "dec" ? -1 : action === "inc5" ? 5 : action === "dec5" ? -5 : 0;
  const newQty = Math.max(1, Math.min(qty + delta, effectiveMax));
  await browseDenomination(ctx, denominationId, newQty);
}

// ---------------------------------------------------------------------------
// My orders
// ---------------------------------------------------------------------------

export async function listMyOrders(ctx: MyContext): Promise<void> {
  ctx.session.state = BotState.HISTORY;
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  const orders = await listUserOrders(prisma, info.id, 10, 0);

  if (!orders.length) {
    await smartEdit(ctx, t(ctx, "order.list_empty"), ckb.backToMain(lang));
    return;
  }

  const lines = [t(ctx, "order.list_title", { count: orders.length }), ""];
  for (let i = 0; i < orders.length; i++) {
    const o = orders[i]!;
    const groups = groupOrderItems(o.items);
    const g = groups[0];
    lines.push(
      t(ctx, "order.list_entry", {
        n: i + 1,
        code: o.orderCode,
        status: statusBadge(o.status),
        product: g ? esc(g.product.name) : "-",
        duration: g ? esc(g.product.durationLabel) : "-",
        type: g ? esc(g.product.type) : "-",
        qty: g ? String(g.quantity) : "-",
        total: orderAmount(o, 2, lang),
        time: ensureUtc(o.createdAt).toFormat("dd/LL/yyyy HH:mm"),
      }),
    );
    lines.push("");
  }
  await smartEdit(ctx, lines.join("\n"), ckb.ordersListKb(orders, lang));
}

export async function allOrderHistory(ctx: MyContext): Promise<void> {
  const info = requireUser(ctx);
  const orders = await listUserOrders(prisma, info.id, 100, 0);

  if (!orders.length) {
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "order.history_empty"), show_alert: true });
    return;
  }

  const lines: string[] = [`=== ${t(ctx, "order.history_file_header")} ===`, t(ctx, "order.history_file_count", { count: orders.length }), ""];
  for (const o of orders) {
    lines.push(`${t(ctx, "order.history_file_order")}: ${o.orderCode}`);
    lines.push(`Status: ${o.status}`);
    lines.push(`${t(ctx, "order.history_file_date")}: ${ensureUtc(o.createdAt).toFormat("dd/LL/yyyy HH:mm")}`);
    lines.push(`${t(ctx, "order.history_file_amount")}: ${orderAmount(o, 2, ctx.session.lang)}`);
    lines.push(`${t(ctx, "order.history_file_items")}:`);
    for (const g of groupOrderItems(o.items)) {
      lines.push(`  - ${g.product.name} × ${g.quantity}  ${formatIdrFor(g.lineTotal, ctx.session.lang)}`);
    }
    lines.push("-".repeat(36));
  }

  const buf = Buffer.from(lines.join("\n"), "utf-8");
  if (ctx.callbackQuery) await ctx.answerCallbackQuery();
  await ctx.api.sendDocument(ctx.chat!.id, new InputFile(buf, "riwayat_order.txt"), {
    caption: t(ctx, "order.all_history_caption", { count: orders.length }),
  });
}

export async function viewOrder(ctx: MyContext, orderId: number): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const order = await getOrder(prisma, orderId);
  // Ownership check, plus WALLET_TOPUP exclusion: a top-up isn't a "My
  // Orders" purchase (it's already visible via the wallet ledger), so it's
  // not reachable through this per-order-id view either — same exclusion
  // listUserOrders applies to the list this screen is normally opened from.
  if (order === null || order.userId !== info.id || order.kind !== OrderKind.PRODUCT) {
    await smartEdit(ctx, t(ctx, "error.order_not_found"), ckb.backToMain(lang));
    return;
  }

  // Item lines show the central-IDR snapshot (+ USDT info); the charged total
  // renders in the order's own transaction currency. A USDT total is always
  // written with a decimal point, so the "≈ $" hint stays in that style there
  // rather than switching to the buyer's decimal comma on the same screen.
  const rate = await currentUsdtRate();
  const hintLang = order.currency === "IDR" ? lang : "en";
  const itemLines = groupOrderItems(order.items).map(
    (g) => `• ${esc(g.product.name)} × ${g.quantity} — ${priceIdr(g.lineTotal, rate, lang, hintLang)}`,
  );

  let text: string;
  if (order.status === OrderStatus.PENDING_PAYMENT) {
    const countdown = order.expiresAt ? formatCountdown(order.expiresAt) : `${config.PAYMENT_WINDOW_MINUTES}:00`;
    if (order.paymentMethod === PaymentMethod.BINANCE_PAY) {
      // Legacy manual-transfer rail (retired for new orders, but existing
      // rows can still carry it) — the only method this Binance-ID copy is
      // actually correct for.
      const binanceId = (await getSetting(prisma, "binance_pay_id")) || config.BINANCE_PAY_ID;
      text = t(ctx, "order.pending_payment_detail", {
        code: order.orderCode,
        lines: itemLines.join("\n"),
        total: orderAmount(order, 4, lang),
        binance_id: esc(binanceId),
        countdown,
      });
    } else {
      // Every auto-confirm rail (Internal/Bybit/BybitBSC/Tokopay/Paydisini/
      // NOWPayments) — was wrongly shown the Binance-ID text above (audit
      // 2026-07-01). Show a generic rail-labeled notice instead; the
      // "🔄 Refresh Status" button orderDetailKb adds below reuses the same
      // on-demand reconcile (checkout.refreshPaymentStatus) the wait screens
      // already use, rather than duplicating each rail's full instructions.
      const methodKey = PENDING_PAYMENT_METHOD_LABEL_KEYS[order.paymentMethod];
      text = t(ctx, "order.pending_payment_rail", {
        code: order.orderCode,
        method: methodKey ? t(ctx, methodKey) : order.paymentMethod,
        lines: itemLines.join("\n"),
        total: orderAmount(order, 4, lang),
        countdown,
      });
      // A TokoPay QR asks for the order total PLUS TokoPay's admin fee. Once the
      // QR exists the exact figure is stored on the order, so show it here too —
      // otherwise "Nominal" reads as the amount to pay and the buyer is short
      // by the fee if they pay it outside the dynamic QR.
      if (order.paymentMethod === PaymentMethod.TOKOPAY && order.gatewayChargeAmount != null) {
        text += "\n\n" + t(ctx, "order.pending_qris_charge", { charge: formatIdrFor(order.gatewayChargeAmount, lang) });
      }
    }
  } else if (
    order.paymentMethod === PaymentMethod.BYBIT_BSC &&
    BSC_TRACKING_STATUSES.includes(order.status)
  ) {
    await smartEdit(ctx, renderBybitBscTrackingScreen(order, lang), ckb.bybitBscTrackingKb(order, lang));
    return;
  } else if (order.status === OrderStatus.PROCESSING) {
    // Payment received for a manual/manual_with_info SKU — awaiting hand
    // fulfilment. Deliberately no ETA/SLA promise (matches the outbox
    // dispatcher's ORDER_PROCESSING_DM wording, Task 4). Uses the translated
    // customerStatusLabel here (NOT statusBadge, which stays English-derived
    // everywhere else in this file) as a deliberate upgrade for this one branch.
    text = t(ctx, "order.detail", {
      code: order.orderCode,
      status: t(ctx, customerStatusLabel(order.status)),
      total: orderAmount(order, 2, lang),
      created: ensureUtc(order.createdAt).toFormat("yyyy-LL-dd HH:mm 'UTC'"),
      lines: itemLines.join("\n"),
    });
    const fulfillment = getOrderFulfillment(order);
    // A game top-up still unresolved at the supplier gets its own wording (audit A5);
    // Premium Apps and a supplier failure keep the generic review line.
    const reviewKey = fulfillment.presentation.reason === "unresolved_at_supplier" ? "order.fulfillment_unresolved" : "order.fulfillment_review";
    const automaticKey = fulfillment.status === "NEEDS_REVIEW" ? reviewKey : fulfillment.status === "QUEUED" ? "order.fulfillment_queued" : fulfillment.status === "SUBMITTING" ? "order.fulfillment_submitting" : "order.fulfillment_processing";
    text += `\n\n${t(ctx, fulfillment.provider === "DIGIFLAZZ" ? automaticKey : "order.processing_reassurance")}`;

    if (order.items[0]?.product.deliveryType === DeliveryType.MANUAL_WITH_INFO) {
      const fields = parseAdditionalFields(order.items[0]?.product.additionalFields ?? null);
      const answers = parseCustomerData(order.customerData);
      if (fields.length && answers.length) {
        const qty = order.items.length;
        const infoLines = answers
          .map((unitAnswers, unitIdx) =>
            fields
              .map((f) => {
                const label = esc((f.label as Record<string, string>)[lang] ?? f.label.en);
                const value = esc(unitAnswers[f.key] ?? "");
                return qty > 1
                  ? t(ctx, "order.processing_info_unit_line", { unit: unitIdx + 1, label, value })
                  : t(ctx, "order.processing_info_line", { label, value });
              })
              .join("\n"),
          )
          .join("\n");
        text += `\n\n${t(ctx, "order.processing_info_header")}\n${infoLines}`;
      }
    }
  } else {
    let credentialsBlock = "";
    if (order.status === OrderStatus.DELIVERED) {
      const groups: Array<[string, string[]]> = [];
      const idx = new Map<number, number>();
      for (const it of order.items) {
        if (!it.stockItem) continue;
        if (!idx.has(it.productId)) {
          idx.set(it.productId, groups.length);
          groups.push([it.product.name, []]);
        }
        groups[idx.get(it.productId)!]![1].push(it.stockItem.credentials);
      }
      if (groups.length) {
        const blocks = groups
          .map(([name, creds]) => `${esc(name)}\n<pre>${esc(creds.join("\n"))}</pre>`)
          .join("\n\n");
        credentialsBlock = `\n\n${t(ctx, "order.detail_credentials", { credentials: blocks })}`;
      }
      // Manual/manual_with_info delivery — stockItem.credentials is always
      // empty (manual SKUs never reserve stock), so the block above never
      // fires for them. deliveredContent carries the admin-typed account
      // instead (fulfillManualOrder, Task 2). Auto orders never set this
      // field, so this is a no-op for every non-manual order.
      if (order.deliveredContent) {
        credentialsBlock += `\n\n${t(ctx, "order.detail_delivered_content", { content: `<pre>${esc(order.deliveredContent)}</pre>` })}`;
      }
    }
    text =
      t(ctx, "order.detail", {
        code: order.orderCode,
        status: statusBadge(order.status),
        total: orderAmount(order, 2, lang),
        created: ensureUtc(order.createdAt).toFormat("yyyy-LL-dd HH:mm 'UTC'"),
        lines: itemLines.join("\n"),
      }) + credentialsBlock;
  }
  await smartEdit(ctx, text, ckb.orderDetailKb(order, lang));
}

/**
 * Refresh Status button on a PROCESSING order's detail screen (order:refresh —
 * distinct from checkout:refresh's payment-status reconcile). Re-renders the
 * bubble from a fresh DB read via viewOrder itself (already no-op-safe on an
 * identical render, chat.ts's smartEdit), then compares status before/after to
 * decide the toast: "no update yet" when nothing changed, a plain ack otherwise
 * (viewOrder's own re-render already shows whatever DID change). Two extra
 * reads on a user-initiated, low-frequency tap is an acceptable cost.
 *
 * The before/after probe checks ownership the same way viewOrder does — a
 * crafted v1:order:refresh:<foreign-order-id> callback must not be able to
 * infer whether a non-owned order's status just changed. When the order
 * doesn't exist or isn't owned by the caller, skip the comparison entirely
 * and let viewOrder render its own error.order_not_found screen; the callback
 * still gets answered (a plain ack, not the no-update toast).
 */
export async function refreshOrderDetail(ctx: MyContext, orderId: number): Promise<void> {
  const info = requireUser(ctx);
  const beforeRaw = await getOrder(prisma, orderId);
  const before = beforeRaw && beforeRaw.userId === info.id ? beforeRaw : null;
  await viewOrder(ctx, orderId);
  if (!before) {
    await ctx.answerCallbackQuery();
    return;
  }
  const afterRaw = await getOrder(prisma, orderId);
  const after = afterRaw && afterRaw.userId === info.id ? afterRaw : null;
  if (after && before.status === after.status) {
    await ctx.answerCallbackQuery({ text: t(ctx, "order.no_update_toast") });
  } else {
    await ctx.answerCallbackQuery();
  }
}

// Removed: per-order review, replacement, and the old delivered-only history
// download. The single "Lihat Semua Riwayat" button now drives allOrderHistory.

// ---------------------------------------------------------------------------
// Wallet / Referral / Language / Restock
// ---------------------------------------------------------------------------

export async function viewWallet(ctx: MyContext): Promise<void> {
  ctx.session.state = BotState.BALANCE;
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const user = await getUser(prisma, info.id);
  const idrBalance = user ? user.walletBalance : new Decimal(0);
  const usdtBalance = user ? user.walletBalanceUsdt : new Decimal(0);
  const text = t(ctx, "wallet.credit_balances", {
    idr: formatIdrFor(idrBalance, lang),
    usdt: formatUsdtBalance(usdtBalance),
  });
  await smartEdit(ctx, text, ckb.walletViewKb(lang));
}

export async function viewReferral(ctx: MyContext): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const code = info.referralCode ?? "";
  const link = `https://t.me/${botUsername() ?? ""}?start=ref_${code}`;

  const agg = await prisma.referral.aggregate({
    where: { referrerId: info.id },
    _count: { id: true },
    _sum: { commission: true },
  });

  const text = t(ctx, "referral.info", {
    percent: String(config.REFERRAL_COMMISSION_PERCENT),
    link,
    count: agg._count.id ?? 0,
    earned: price(new Decimal(agg._sum.commission ?? 0)),
  });
  // Referral sits under the Help Center.
  await smartEdit(ctx, text, ckb.backKb(lang, ckb.cb("help", "open")));
}

/**
 * Back target of the Language / Currency settings: the Help Center, but only
 * for a customer who has finished onboarding — a stored display currency and
 * no /start onboarding in progress. During onboarding (or with no currency
 * yet) the pickers show no Back at all, so the first-run flow can only end by
 * choosing a currency (requireCurrency would block the Back tap anyway; the
 * button is simply never offered).
 */
function settingsBackTarget(ctx: MyContext): string | undefined {
  return ctx.session.onboarding == null && ctx.session.dbUser?.preferredCurrency ? ckb.cb("help", "open") : undefined;
}

export async function showLanguageMenu(ctx: MyContext): Promise<void> {
  await smartEdit(ctx, t(ctx, "language.choose"), ckb.languageKb(ctx.session.lang, settingsBackTarget(ctx)));
}

/**
 * §10 — Help Center hub ("Pusat Bantuan"): a Home destination that fans out to
 * every support/info screen (referral, language, FAQ, terms, support, my
 * tickets) without crowding Home itself with six buttons.
 */
export async function showHelpCenter(ctx: MyContext): Promise<void> {
  ctx.session.state = BotState.HELP;
  await smartEdit(ctx, t(ctx, "help.title"), ckb.helpCenterKb(ctx.session.lang));
}

export async function setLanguage(ctx: MyContext, code: string): Promise<void> {
  const info = requireUser(ctx);
  await setUserLanguage(prisma, info.id, code);
  info.language = code.toUpperCase();
  ctx.session.lang = code.toLowerCase();
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "language.set") });
  if (ctx.session.onboarding === "language" || ctx.session.onboarding === "currency" || !info.preferredCurrency) {
    // /start onboarding: language done, currency next (never derived from it).
    // A duplicate/stale lang:set tap while already on the currency step just
    // re-shows the currency picker and stays there.
    // A user with no currency yet goes to the picker too even when onboarding
    // was never started: /language (and the Help Center / persistent-keyboard
    // Language entry) is exempt from requireCurrency, so without this they
    // would land on the main menu having never chosen a currency.
    ctx.session.onboarding = "currency";
    await showCurrencyMenu(ctx);
    return;
  }
  await showMainMenu(ctx);
}

/**
 * Language settings entry points outside /start (/language, the Help Center
 * button, the persistent-keyboard label). A user who already has a currency
 * and is sitting on a leftover, unfinished /start onboarding abandons it
 * here, so their language pick ends at the main menu and a remembered deep
 * link can never pop up later. A user with no currency keeps their
 * onboarding (they still have to pick one).
 */
export async function openLanguageMenu(ctx: MyContext): Promise<void> {
  if (ctx.session.dbUser?.preferredCurrency) {
    ctx.session.onboarding = null;
    ctx.session.pendingDeepLinkDenomId = undefined;
  }
  await showLanguageMenu(ctx);
}

export async function showCurrencyMenu(ctx: MyContext): Promise<void> {
  await smartEdit(ctx, t(ctx, "currency.choose"), ckb.currencyKb(ctx.session.lang, settingsBackTarget(ctx)));
}

/**
 * `v1:cur:set:<USD|IDR>` — store the display-currency preference. An unknown
 * or wrong-case code is treated as a stale/forged button: toast and change
 * nothing. Idempotent (a double tap re-writes the same value). Finishes
 * onboarding if it was in progress (opening a remembered deep link), and
 * otherwise just re-renders the main menu.
 */
export async function setCurrency(ctx: MyContext, code: string): Promise<void> {
  const currency = parseDisplayCurrency(code);
  if (!currency) {
    logger.warn({ code }, "A currency button carried an unsupported currency code, so it was treated as a stale screen and nothing was changed.");
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
    return;
  }
  const info = requireUser(ctx);
  await setUserPreferredCurrency(prisma, info.id, currency);
  info.preferredCurrency = currency;
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t(ctx, "currency.set") });

  // A remembered deep link only ever resumes the onboarding that stored it;
  // it is cleared either way so a later currency tap can't open it.
  const wasOnboarding = ctx.session.onboarding != null;
  ctx.session.onboarding = null;
  const pendingDenomId = ctx.session.pendingDeepLinkDenomId;
  ctx.session.pendingDeepLinkDenomId = undefined;
  if (wasOnboarding && pendingDenomId !== undefined) {
    await browseDenomination(ctx, pendingDenomId);
    return;
  }
  await showMainMenu(ctx);
}

export async function subscribeRestock(ctx: MyContext, denominationId: number): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const denomination = await getDenominationWithProduct(prisma, denominationId);
  if (!denomination || !(await isServiceActive(prisma, denomination.product.category.group as CategoryGroup | null, "bot"))) {
    const msg = t(ctx, denomination ? "error.service_unavailable" : "error.try_again");
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: msg, show_alert: true });
    await smartEdit(ctx, msg, ckb.backToMain(lang));
    return;
  }
  // Provider/manual SKUs never run out of local stock, so there is nothing to
  // restock; answer with a toast only and leave the product bubble untouched.
  if (!usesLocalInventory(denomination)) {
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery({ text: t(ctx, "browse.restock_not_needed"), show_alert: true });
    }
    return;
  }
  const isNew = await subscribeToRestock(prisma, info.id, denominationId);
  const msg = t(ctx, isNew ? "browse.subscribed_restock" : "browse.already_subscribed");
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: msg });
  // Edit the denomination bubble into a confirmation so the tap leaves a visible
  // trace, instead of an ephemeral toast that vanishes on the next interaction.
  await smartEdit(ctx, msg, ckb.restockSubscribedKb(denominationId, lang));
}

// ---------------------------------------------------------------------------
// My Tickets (user-side ticket history)
// ---------------------------------------------------------------------------

export async function listMyTickets(ctx: MyContext, requestedPage = 1): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;
  const page = Number.isSafeInteger(requestedPage) ? Math.max(1, requestedPage) : 1;
  const { rows: tickets, total } = await listUserTicketsPaged(prisma, info.id, { page, pageSize: 6 });
  if (!tickets.length) {
    await smartEdit(ctx, t(ctx, "ticket.list_empty"), ckb.backToMain(lang));
    return;
  }
  await smartEdit(ctx, t(ctx, "ticket.list_title"), ckb.myTicketsKb(tickets, lang, page, total));
}

export async function viewMyTicket(ctx: MyContext, ticketId: number): Promise<void> {
  const info = requireUser(ctx);
  const lang = ctx.session.lang;

  const ticket = await getTicketWithOrder(prisma, ticketId);
  if (ticket === null || ticket.userId !== info.id) {
    await smartEdit(ctx, t(ctx, "error.ticket_not_found"), ckb.backToMain(lang));
    return;
  }
  const messages = await listTicketMessages(prisma, ticketId, 10);

  // Task 1 fix: WAITING_ADMIN/WAITING_CUSTOMER are now live values (see
  // TicketStatus's own doc comment, @app/core/enums) — labeled under the
  // same bucket as their OPEN/REPLIED counterpart so a ticket doesn't show
  // a raw enum string once it's been replied to more than once.
  const statusLabels: Record<string, string> = {
    [TicketStatus.OPEN]: t(ctx, "helpdesk.status_new"),
    [TicketStatus.WAITING_ADMIN]: t(ctx, "helpdesk.status_new"),
    [TicketStatus.IN_PROGRESS]: t(ctx, "helpdesk.status_progress"),
    [TicketStatus.REPLIED]: t(ctx, "helpdesk.status_waiting"),
    [TicketStatus.WAITING_CUSTOMER]: t(ctx, "helpdesk.status_waiting"),
    [TicketStatus.RESOLVED]: t(ctx, "helpdesk.resolved"),
    [TicketStatus.CLOSED]: t(ctx, "helpdesk.closed"),
  };
  const header = t(ctx, "ticket.view_title", {
    id: ticket.ticketNumber ?? ticketId,
    status: statusLabels[ticket.status] ?? ticket.status,
    date: ensureUtc(ticket.createdAt).toFormat("yyyy-LL-dd HH:mm"),
  });

  const parts = [header, `<code>${esc(ticket.ticketNumber ?? `#${ticketId}`)}</code>`];
  if (ticket.order) {
    const s = summarizeTicketOrder(ticket.order);
    const warrantyLine = s.warranty
      ? s.warranty.active
        ? `\n${t(ctx, "ticket.order_warranty_until", { date: s.warranty.untilDisplay })}`
        : `\n${t(ctx, "ticket.order_warranty_expired")}`
      : "";
    parts.push(
      t(ctx, "ticket.order_summary", {
        code: ticket.order.orderCode,
        status: s.statusBadge,
        product: s.productLine,
        warranty: warrantyLine,
      }),
    );
  }
  parts.push("");

  if (messages.length) {
    if (!messages.some((message) => message.senderType === SenderType.USER && message.content === ticket.message && Math.abs(message.createdAt.getTime() - ticket.createdAt.getTime()) < 5000)) parts.push(t(ctx, "ticket.message_user", { time: ensureUtc(ticket.createdAt).toFormat("HH:mm dd/LL"), content: esc(ticket.message.slice(0, 600)) }));
    for (const msg of messages) {
      const timeStr = ensureUtc(msg.createdAt).toFormat("HH:mm dd/LL");
      const key = msg.senderType === SenderType.USER ? "ticket.message_user" : "ticket.message_admin";
      parts.push(t(ctx, key, { time: timeStr, content: esc(msg.content.slice(0, 180)) }));
    }
  } else {
    parts.push(
      t(ctx, "ticket.message_user", {
        time: ensureUtc(ticket.createdAt).toFormat("HH:mm dd/LL"),
        content: esc(ticket.message.slice(0, 1200)),
      }),
    );
    if (ticket.adminReply) {
      const replyTime = ticket.repliedAt ? ensureUtc(ticket.repliedAt).toFormat("HH:mm dd/LL") : "—";
      parts.push(t(ctx, "ticket.message_admin", { time: replyTime, content: esc(ticket.adminReply.slice(0, 1200)) }));
    }
  }

  const reopenable =
    ticket.status === TicketStatus.CLOSED && ticket.closedAt != null
      ? addDays(ticket.closedAt, TICKET_REOPEN_WINDOW_DAYS).getTime() >= Date.now()
      : false;

  await smartEdit(ctx, parts.join("\n\n"), ckb.ticketViewKb(ticketId, ticket.status, lang, reopenable));
}

// ---------------------------------------------------------------------------
// Shortcut commands
// ---------------------------------------------------------------------------

export async function listprodukCommand(ctx: MyContext): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  await browseGroups(ctx);
}

export async function languageCommand(ctx: MyContext): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  await openLanguageMenu(ctx);
}

export async function currencyCommand(ctx: MyContext): Promise<void> {
  ctx.session.awaitingQtyDenomId = undefined;
  await showCurrencyMenu(ctx);
}

/** Most hits a Game Top Up search keeps in its snapshot (PAGE_SIZE per page). */
const GAME_SEARCH_LIMIT = 50;
/** A typed query is cut to this many characters before searching. */
const SEARCH_QUERY_MAX_CHARS = 100;

async function renderGameSearchPage(ctx: MyContext, page: number): Promise<void> {
  const lang = ctx.session.lang;
  const snap = sc(ctx).searchSnapshot!;
  const totalPages = Math.max(1, Math.ceil(snap.hits.length / PAGE_SIZE));
  const slice = snap.hits.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  // Reached by Back from a product photo too (search:page:<n>) — a text screen.
  await dropTappedPhotoBubble(ctx);
  forgetCatalogPath(ctx);
  await menuAnchor(
    ctx,
    `${t(ctx, "search.results", { query: esc(snap.query), count: snap.hits.length })}\n${t(ctx, "hint.search")}`,
    ckb.gameSearchResultsKb(slice, page, totalPages, lang),
  );
  // A product opened from this page goes Back to it (originBackTarget).
  sc(ctx).browseOrigin = { kind: "search", page };
  // The hint tells the buyer to type a name, so the next text is a new query.
  sc(ctx).searchAwaiting = true;
}

/** Search: Game Top Up only, ranked + alias-aware, paged from a snapshot. */
async function runGameSearch(ctx: MyContext, rawQuery: string): Promise<void> {
  const lang = ctx.session.lang;
  const query = rawQuery.trim().slice(0, SEARCH_QUERY_MAX_CHARS);
  const products = await searchCatalog(prisma, query, "bot", GAME_SEARCH_LIMIT, {
    groups: [CategoryGroup.GAME_TOPUP],
    aliases: true,
  });
  if (!products.length) {
    delete sc(ctx).searchSnapshot;
    delete sc(ctx).browseOrigin;
    forgetCatalogPath(ctx);
    await menuAnchor(
      ctx,
      `${t(ctx, "search.no_results", { query: esc(query) })}\n${t(ctx, "hint.search_empty")}`,
      ckb.gameSearchEmptyKb(lang),
    );
    // "Try another name": the next typed text is a new query.
    sc(ctx).searchAwaiting = true;
    return;
  }
  sc(ctx).searchSnapshot = {
    query,
    hits: products.map((p) => ({
      id: p.id,
      name: p.name,
      serviceKey: serviceForCategoryGroup(p.category.group as CategoryGroup | null).translationKey,
    })),
  };
  await renderGameSearchPage(ctx, 0);
}

/** `search:page:<n>` — Prev/Next over the stored snapshot; a missing or short one is a stale screen. */
export async function searchPage(ctx: MyContext, page: number): Promise<void> {
  const snap = sc(ctx).searchSnapshot;
  const totalPages = snap ? Math.max(1, Math.ceil(snap.hits.length / PAGE_SIZE)) : 0;
  if (!snap || !Number.isInteger(page) || page < 0 || page >= totalPages) {
    await ctx.answerCallbackQuery({ text: t(ctx, "error.stale_screen") });
    return;
  }
  await renderGameSearchPage(ctx, page);
}

/** Back of the search prompt: the results page it was opened from while that
 * page still exists in the snapshot (`[← Back, 🏠 Menu]`), else the main menu
 * (a single Back). Same rule as a product opened from the results. */
function searchPromptKb(ctx: MyContext) {
  const origin = sc(ctx).browseOrigin?.kind === "search" ? originBackTarget(ctx) : undefined;
  return ckb.backKb(ctx.session.lang, origin ?? ckb.cb("menu", "main"));
}

/** `search:again` — turn the bubble into the search prompt and arm the next typed text as the query. */
export async function searchAgain(ctx: MyContext): Promise<void> {
  await smartEdit(ctx, t(ctx, "hint.search"), searchPromptKb(ctx));
  sc(ctx).searchAwaiting = true;
}

export async function searchCommand(ctx: MyContext): Promise<void> {
  const query = (typeof ctx.match === "string" ? ctx.match : "").trim();
  if (!query) {
    await menuAnchor(ctx, `${t(ctx, "search.no_query")}\n${t(ctx, "hint.search")}`, searchPromptKb(ctx));
    sc(ctx).searchAwaiting = true;
    return;
  }
  await runGameSearch(ctx, query);
}
