import { CONFIG } from "./config.js?v=20261129-space-provenance";
import { fallbackUniverseData, loadUniverseData, reloadMigrationOutflow } from "./data-service.js?v=20261129-space-provenance";
import { UniverseScene } from "./scene.js?v=20261129-space-provenance";
import { zkfolOverview } from "./v3-scene.js?v=20261129-space-provenance";
import { retainOutflowHistory } from "./migration-flow.js?v=20261129-space-provenance";

const dom = {
  status: document.getElementById("data-status"),
  refresh: document.getElementById("refresh-data"),
  loading: document.getElementById("loading-screen"),
  loadingMessage: document.getElementById("loading-message"),
  loadingElapsed: document.getElementById("loading-elapsed"),
  walletSearch: document.getElementById("wallet-search"),
  walletSearchInput: document.getElementById("wallet-search-input"),
  walletSearchFeedback: document.getElementById("wallet-search-feedback"),
  detailPanel: document.getElementById("detail-panel"),
  detailKicker: document.getElementById("detail-kicker"),
  detailTitle: document.getElementById("detail-title"),
  detailDescription: document.getElementById("detail-description"),
  detailMetrics: document.getElementById("detail-metrics"),
  detailLink: document.getElementById("detail-link"),
  detailClose: document.getElementById("detail-close"),
  brandSupplyTotal: document.getElementById("brand-supply-total"),
  showAll: document.getElementById("show-all"),
  showXray: document.getElementById("show-xray"),
  groupButtons: [...document.querySelectorAll("[data-focus-group]")],
  governanceButtons: [...document.querySelectorAll("[data-governance-filter]")],
  curatedButtons: [...document.querySelectorAll("[data-curated-filter]")],
  labels: [...document.querySelectorAll("[data-label]")],
  viewButtons: [...document.querySelectorAll("[data-view]")],
  quoteButtons: [...document.querySelectorAll("[data-quote]")]
};
const zkfolDom = {
  detailPanel: document.getElementById("zkfol-panel"), detailKicker: document.getElementById("zkfol-kicker"),
  detailTitle: document.getElementById("zkfol-title"), detailDescription: document.getElementById("zkfol-description"),
  detailMetrics: document.getElementById("zkfol-metrics"), detailLink: document.getElementById("zkfol-link")
};

let walletSearchFeedbackTimer = null;

const state = {
  data: fallbackUniverseData(),
  quote: "usd",
  view: "dao",
  visualMode: "all",
  focusGroup: null,
  selection: null,
  loading: false
};
let outflowLoading=false;

const scene = new UniverseScene(document.getElementById("universe-canvas"), {
  onSelect: (selection) => {
    state.selection = selection;
    setVisualModeActive(state.visualMode === "group"
      ? "group"
      : selection ? "xray" : state.visualMode);
    renderSelection(selection || undefined);
  },
  onLabels: updateLabels
});

scene.build(state.data);
updateCuratedFilters();

function setWalletSearchFeedback(message = "", tone = "") {
  if (walletSearchFeedbackTimer) {
    window.clearTimeout(walletSearchFeedbackTimer);
    walletSearchFeedbackTimer = null;
  }
  dom.walletSearchFeedback.textContent = message;
  dom.walletSearch.classList.toggle("is-error", tone === "error");
  dom.walletSearch.classList.toggle("is-success", tone === "success");
  dom.walletSearchInput.setAttribute("aria-invalid", String(tone === "error"));
  if (tone === "success") {
    walletSearchFeedbackTimer = window.setTimeout(() => {
      walletSearchFeedbackTimer = null;
      setWalletSearchFeedback();
    }, 1800);
  }
}

function findWalletAddress() {
  const candidate = dom.walletSearchInput.value.trim();
  if (!window.ethers?.utils?.isAddress(candidate)) {
    setWalletSearchFeedback("Enter a valid Ethereum address.", "error");
    dom.walletSearchInput.focus();
    return;
  }
  const address = window.ethers.utils.getAddress(candidate);
  const selection = scene.selectAddress(address);
  if (!selection) {
    setWalletSearchFeedback("Address not found in the loaded map.", "error");
    dom.walletSearchInput.focus();
    return;
  }
  dom.walletSearchInput.value = address;
  setWalletSearchFeedback("Wallet highlighted.", "success");
}

function compactNumber(value, maximumFractionDigits = 2) {
  if (!Number.isFinite(Number(value))) return "—";
  const number = Number(value);
  if (Math.abs(number) >= 1e12) return `${(number / 1e12).toLocaleString("en-CH", { maximumFractionDigits })} T`;
  if (Math.abs(number) >= 1e9) return `${(number / 1e9).toLocaleString("en-CH", { maximumFractionDigits })} B`;
  if (Math.abs(number) >= 1e6) return `${(number / 1e6).toLocaleString("en-CH", { maximumFractionDigits })} M`;
  if (Math.abs(number) >= 1e3) return `${(number / 1e3).toLocaleString("en-CH", { maximumFractionDigits })} K`;
  return number.toLocaleString("en-CH", { maximumFractionDigits: Math.abs(number) < 1 ? 6 : maximumFractionDigits });
}

function quoteValue(valueUsd) {
  const value = Number(valueUsd || 0);
  if (!(value > 0)) return "—";
  if (state.quote === "eth") {
    const ethUsd = state.data.market.ethUsd;
    return ethUsd > 0 ? `${compactNumber(value / ethUsd, 4)} ETH` : "— ETH";
  }
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: value < 100 ? 2 : 0
  }).format(value);
}

function formatMetric(value) {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value.toLocaleString("en-CH") : "—";
  if (value.amount !== undefined) return `${compactNumber(value.amount)} ${value.symbol || ""}`.trim();
  if (value.kind === "price") {
    if (state.quote === "eth") return `${compactNumber(value.valueEth, 8)} ETH`;
    return value.valueUsd > 0 ? new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumSignificantDigits: 5 }).format(value.valueUsd) : "—";
  }
  return String(value);
}

function defaultSelection() {
  const data = state.data;
  const totalSupply = data.tokens.cult.totalSupply || 0;
  const directBurned = data.tokens.cult.directBurnedSupply
    ?? data.tokens.cult.burnedSupply
    ?? 0;
  const unicryptUnclaimable = data.tokens.cult.unicryptUnclaimableSupply || 0;
  const inactive = data.tokens.cult.inactiveSupply
    ?? directBurned + unicryptUnclaimable;
  const backing = data.tokens.dcult.backingCult || data.tokens.dcult.totalSupply || 0;
  const liquid = Math.max(0, totalSupply - inactive - backing);
  return {
    kicker: "MAXIMUM SUPPLY",
    title: "CULT",
    description: scene.supplyDisplayProjection?.excludedCultRaw && scene.supplyDisplayProjection.excludedCultRaw !== "0"
      ? "The maximum CULT supply. The deployer's test CULT balance is excluded from the map."
      : "The complete maximum supply, with every unit of CULT represented exactly once.",
    valueUsd: totalSupply * (data.market.cultUsd || 0),
    tokenAmount: totalSupply,
    tokenSymbol: "CULT",
    metrics: [
      ["Liquid CULT", { amount: liquid, symbol: "CULT" }],
      ["dCULT-backed CULT", { amount: backing, symbol: "CULT" }],
      ["Inactive CULT", { amount: inactive, symbol: "CULT" }]
    ]
  };
}

function selectionForView(view) {
  const data = state.data;
  if (view === "lm") {
    return {
      kicker: "LIQUIDITY MANAGER",
      title: "LM Cluster",
      description: "A dedicated transparent space for the two current LM wallets and their live-discovered assets and positions.",
      valueUsd: data.lm.valueUsd,
      metrics: [
        ["Wallets", data.lm.wallets.length],
        ["Assets", data.lm.wallets.reduce((sum, wallet) => sum + wallet.assets.length, 0)],
        ["LP position NFTs", data.lm.wallets.reduce((sum, wallet) => sum + wallet.positionCount, 0)],
        ["Active", data.lm.wallets.reduce((sum, wallet) => sum + (wallet.activePositionCount || 0), 0)]
      ]
    };
  }
  if (view === "tokens") {
    return {
      kicker: "RELATIONSHIP VIEW",
      title: "CULT × dCULT",
      description: "Overlapping shells show wallets holding both tokens as a spatial intersection. Direct burn addresses and unclaimable UNCX locks are excluded from active CULT.",
      metrics: [
        ["Active CULT", `${compactNumber(data.tokens.cult.activeSupply)} CULT`],
        ["Inactive excluded", `${compactNumber(data.tokens.cult.inactiveSupply ?? data.tokens.cult.burnedSupply)} CULT`],
        ["dCULT", `${compactNumber(data.tokens.dcult.totalSupply)} dCULT`],
        ["Mixed wallets", data.wallets.filter((wallet) => wallet.category === "shared").length],
        ["Unicrypt / UNCX", data.unicrypt?.wallets?.length || 0]
      ]
    };
  }
  return defaultSelection();
}

function renderSelection(selection = defaultSelection()) {
  renderPanel(selection.space === "zkfol" ? defaultSelection() : selection, dom);
  renderPanel(selection.space === "zkfol" ? selection : zkfolOverview(state.data), zkfolDom);
}

function renderPanel(selection, target) {
  target.detailPanel.hidden = false;
  target.detailPanel.dataset.kind=selection.kind||"cluster";
  target.detailKicker.textContent = selection.kicker || "DETAIL";
  target.detailTitle.textContent = selection.title || "Selection";
  target.detailDescription.textContent = selection.description || "";
  const metrics = [];
  if (selection.valueUsd !== undefined) metrics.push(["Value", quoteValue(selection.valueUsd)]);
  if (selection.tokenAmount !== undefined) metrics.push(["Balance", `${compactNumber(selection.tokenAmount)} ${selection.tokenSymbol || ""}`.trim()]);
  metrics.push(...(selection.metrics || []));
  target.detailMetrics.replaceChildren(...metrics.map(([label, value]) => {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const detail = document.createElement("dd");
    term.textContent = label;
    detail.textContent = formatMetric(value);
    row.append(term, detail);
    return row;
  }));
  const addRecords=(label,records,recipient=false)=>{
    if(!records?.length)return;
    const details=document.createElement("details");details.className="flow-records";
    const summary=document.createElement("summary");summary.textContent=`${label} (${records.length})`;details.append(summary);
    for(const record of records){
      const link=document.createElement("a");link.target="_blank";link.rel="noopener noreferrer";
      link.href=recipient?`${CONFIG.network.explorer}${record.address}`:`https://etherscan.io/tx/${record.hash}`;
      link.textContent=recipient?`${record.address.slice(0,6)}…${record.address.slice(-4)} · ${quoteValue(record.valueUsd)}`
        :`${compactNumber(Number(record.raw)/10**record.decimals,6)} ${record.symbol} → ${record.to.slice(0,6)}…${record.to.slice(-4)}`;
      details.append(link);
    }
    target.detailMetrics.append(details);
  };
  addRecords("Recipients",selection.flowRecipients,true);
  addRecords("Transactions",selection.flowTransactions);
  addRecords("Awaiting classification",selection.flowReview);
  if(selection.flowWarnings?.length){
    const details=document.createElement("details");details.className="flow-records";
    const summary=document.createElement("summary");summary.textContent="History availability";details.append(summary);
    for(const warning of selection.flowWarnings){const row=document.createElement("p");row.textContent=warning;details.append(row);}
    target.detailMetrics.append(details);
  }
  if(selection.kind==="outflow-aggregate"){
    const retry=document.createElement("button");retry.type="button";retry.className="quiet-button";
    retry.textContent=outflowLoading?"Reading history…":"Reload history";retry.disabled=outflowLoading||state.loading;
    retry.addEventListener("click",retryOutflowHistory);target.detailMetrics.append(retry);
  }
  const explorerUrl = selection.explorerUrl
    || (selection.address && window.ethers?.utils?.isAddress(selection.address)
      ? `${CONFIG.network.explorer}${selection.address}`
      : null);
  if (explorerUrl) {
    target.detailLink.href = explorerUrl;
    target.detailLink.textContent = selection.linkLabel || "Open source ↗";
    target.detailLink.hidden = false;
  } else {
    target.detailLink.hidden = true;
    target.detailLink.removeAttribute("href");
  }
}

async function retryOutflowHistory(){
  if(outflowLoading||state.loading)return;
  outflowLoading=true;renderSelection(state.selection||undefined);
  try{
    const next=await reloadMigrationOutflow({blockTag:state.data.blockTag,market:state.data.market});
    state.data={...state.data,outflow:retainOutflowHistory(state.data.outflow,next,state.data.market),
      warnings:state.data.warnings.filter(message=>!message.startsWith("Migration outflow"))};
    if(!state.data.outflow.complete)state.data.warnings.push("Migration outflow history is partial; inspect the Outflow card");
    if(state.data.outflow.review?.length)state.data.warnings.push(`Migration outflow: ${state.data.outflow.review.length} contract payments await classification`);
    if(state.data.outflow.totals.length&&!state.data.outflow.valuationComplete)state.data.warnings.push("Migration outflow: some asset prices are unavailable");
    scene.build(state.data);
    applySceneVisualMode();
    if(scene.outflowVisual){scene.selectObject(scene.outflowVisual.mesh);scene.fastRotateTo(scene.outflowVisual.position);}
    updateStatus(state.data);
  }catch(error){
    state.data.warnings.push(`Migration outflow: ${error.message}`);updateStatus(state.data);
  }finally{outflowLoading=false;renderSelection(state.selection||undefined);}
}

function setVisualModeActive(mode) {
  dom.showAll.setAttribute("aria-pressed", String(mode === "all"));
  dom.showXray.setAttribute("aria-pressed", String(mode === "xray"));
  dom.groupButtons.forEach((button) => {
    button.setAttribute("aria-pressed", String(mode === "group" && button.dataset.focusGroup === state.focusGroup));
  });
}

function showFullColorView() {
  state.visualMode = "all";
  state.focusGroup = null;
  scene.setXrayMode(false);
  state.selection = null;
  setVisualModeActive("all");
  renderSelection();
}

function showXrayView() {
  state.visualMode = "xray";
  state.focusGroup = null;
  scene.setXrayMode(true);
  state.selection = null;
  setVisualModeActive("xray");
  renderSelection();
}

function showGroupFocus(group) {
  if (state.visualMode === "group" && state.focusGroup === group) {
    showFullColorView();
    return;
  }
  state.visualMode = "group";
  state.focusGroup = group;
  scene.setGroupFocus(group);
  state.selection = null;
  if(group==="outflow"&&scene.outflowVisual){
    scene.selectObject(scene.outflowVisual.mesh);
    scene.fastRotateTo(scene.outflowVisual.position);
  }
  setVisualModeActive("group");
  renderSelection(state.selection||undefined);
}

function applySceneVisualMode() {
  if (state.visualMode === "group" && state.focusGroup) scene.setGroupFocus(state.focusGroup);
  else scene.setXrayMode(state.visualMode === "xray");
}

function updateLabels(positions) {
  dom.labels.forEach((label) => {
    const position = positions[label.dataset.label];
    if (!position) {
      label.style.opacity = "0";
      return;
    }
    label.style.left = `${position.x}px`;
    label.style.top = `${position.y}px`;
    label.style.opacity = position.visible ? "1" : "0";
  });
}

function updateStatus(data) {
  dom.status.classList.remove("is-live", "is-partial");
  const cultComplete = data.completeness.complete
    ?? (Boolean(data.completeness.cult.allPagesLoaded) && Boolean(data.completeness.dcult.allPagesLoaded));
  const zkfolComplete = Boolean(data.zkfol?.available && data.zkfol.completeness?.complete);
  const complete = cultComplete && zkfolComplete;
  const portfolio = data.portfolio;
  const allReferences = portfolio?.references || [];
  const references = allReferences.filter((row) => !(row.hideWhenEmpty && row.valuationStatus === "empty"));
  const configuredCount = (portfolio?.configuredCount ?? allReferences.length) - (allReferences.length - references.length);
  const portfolioSummary = portfolio ? [
    `Portfolio: ${references.filter((row) => row.valueUsd > 0).length} / ${configuredCount} positions valued`,
    ...references.filter((row) => !(row.valueUsd > 0)).map((row) => `${row.label}: ${row.valuationStatus === "empty" ? "no current balance" : row.valuationStatus === "unpriced" ? "balance loaded; price unavailable" : "balance data unavailable"}`)
  ].join("\n") : null;
  const portfolioButton = dom.groupButtons.find((button) => button.dataset.focusGroup === "portfolio");
  if (portfolioButton) portfolioButton.title = portfolioSummary || "Portfolio data unavailable";
  const flow=data.outflow;
  const outflowSummary=flow?.totals?.length
    ? `Outflow: ${flow.totals.map(asset=>`${compactNumber(asset.amount,4)} ${asset.symbol}`).join(" · ")}${flow.complete?"":" · partial history"}`
    : "Outflow history unavailable — select Outflow for details";
  const outflowButton=dom.groupButtons.find(button=>button.dataset.focusGroup==="outflow");
  if(outflowButton)outflowButton.title=outflowSummary;
  const relaxedLayout = scene.supplyPacking?.stats.constraintFallbackUsed === true;
  if (data.warnings.length || !complete || portfolio?.complete === false || relaxedLayout || data.refreshFailure) {
    dom.status.classList.add("is-partial");
    const label = data.refreshFailure ? "Previous data; refresh failed" : complete
      ? relaxedLayout ? "Live data with relaxed layout" : "Live data with warnings"
      : "Partial data";
    dom.status.setAttribute("aria-label", label);
    dom.status.title = [
      label,
      portfolioSummary,
      outflowSummary,
      data.refreshFailure,
      relaxedLayout ? scene.supplyPacking?.stats.probeFallbackUsed
        ? "Colour grouping was simplified so all loaded wallets stay visible. Balances and bubble sizes are unchanged."
        : "Strict shell/contact layout rules were relaxed. Holder amounts and sizes are unchanged." : null,
      ...data.warnings
    ].filter(Boolean).join("\n");
  } else {
    dom.status.classList.add("is-live");
    dom.status.setAttribute("aria-label", "Live data");
    dom.status.title = ["Live data", portfolioSummary,outflowSummary].filter(Boolean).join("\n");
  }
}

function updateGovernanceFilters(data) {
  const governance = data.governance || {};
  dom.governanceButtons.forEach((button) => {
    const countKey = button.dataset.governanceFilter;
    const count = Number(governance.counts?.[countKey] || 0);
    const available = Boolean(governance.available && count > 0);
    button.disabled = !available;
    const label = button.textContent.trim();
    button.title = available
      ? `${label}: ${count.toLocaleString("en-CH")} wallets · block ${Number(governance.blockTag || 0).toLocaleString("en-CH")}`
      : `${label}: ${governance.reason || "live governance status unavailable"}`;
  });
}

function updateCuratedFilters() {
  dom.curatedButtons.forEach((button) => {
    const filterKey = button.dataset.curatedFilter;
    const definition = CONFIG.holderFilters?.[filterKey];
    const count = scene.focusGroupCount(button.dataset.focusGroup);
    const total = Number(definition?.addresses?.length || 0);
    button.disabled = count <= 0;
    button.title = count > 0
      ? `${definition.label}: ${count.toLocaleString("en-CH")} currently represented of ${total.toLocaleString("en-CH")} curated addresses`
      : `${definition?.label || button.textContent.trim()}: no wallet currently represented`;
  });
}

function updateBrandSupply(data) {
  const trillions = Math.floor(Number(data.tokens.cult.totalSupply || 0) / 1e9) / 1000;
  dom.brandSupplyTotal.textContent = `${trillions.toLocaleString("en-CH", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3
  })} T`;
  const zkfolTotal = document.getElementById("zkfol-supply-total");
  if (zkfolTotal) zkfolTotal.textContent = data.zkfol?.available
    ? `${data.zkfol.token.totalSupply >= 1e12
      ? `${(Math.floor(data.zkfol.token.totalSupply / 1e9) / 1000).toLocaleString("en-CH", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} T`
      : compactNumber(data.zkfol.token.totalSupply, 3)} supply` : "Data unavailable";
}

async function refresh() {
  if (state.loading) return;
  state.loading = true;
  dom.refresh.disabled = true;
  dom.loading.classList.remove("is-hidden");
  dom.status.classList.remove("is-live", "is-partial");
  const previousData = state.data;
  const hasPreviousData = Number(previousData.tokens.cult.totalSupply) > 0;
  const startedAt = Date.now();
  const onProgress = (message) => {
    dom.loadingMessage.textContent = message;
    dom.status.title = message;
    dom.status.setAttribute("aria-label", message);
  };
  onProgress("Connecting to data sources...");
  dom.loadingElapsed.textContent = "";
  const elapsedTimer = window.setInterval(() => {
    dom.loadingElapsed.textContent = `${Math.floor((Date.now() - startedAt) / 1000)}s elapsed. Large holder lists can take several minutes.`;
  }, 1000);
  try {
    const data = await loadUniverseData({ onProgress });
    if(previousData.outflow?.available&&!data.outflow?.complete){
      data.outflow=retainOutflowHistory(previousData.outflow,data.outflow,data.market);
    }
    onProgress("Building the 3D layout...");
    await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    state.data = data;
    scene.build(data);
    updateCuratedFilters();
    updateBrandSupply(data);
    updateGovernanceFilters(data);
    scene.focus(state.view, true);
    applySceneVisualMode();
    updateStatus(data);
  } catch (error) {
    console.error("Universe data load failed", error);
    state.data = hasPreviousData
      ? { ...previousData, refreshFailure: error.message || "Live refresh failed" }
      : fallbackUniverseData();
    if (!hasPreviousData) state.data.warnings = [error.message || "Live data could not be loaded"];
    scene.build(state.data);
    updateCuratedFilters();
    updateBrandSupply(state.data);
    updateGovernanceFilters(state.data);
    applySceneVisualMode();
    updateStatus(state.data);
  } finally {
    window.clearInterval(elapsedTimer);
    state.selection = null;
    state.loading = false;
    dom.refresh.disabled = false;
    dom.loading.classList.add("is-hidden");
    renderSelection();
  }
}

dom.viewButtons.forEach((button) => {
  button.addEventListener("click", () => {
    state.view = button.dataset.view;
    dom.viewButtons.forEach((candidate) => candidate.setAttribute("aria-pressed", String(candidate === button)));
    scene.focus(state.view);
    scene.clearSelection();
    state.selection = selectionForView(state.view);
    renderSelection(state.selection);
  });
});

dom.quoteButtons.forEach((button) => {
  button.addEventListener("click", () => {
    state.quote = button.dataset.quote;
    dom.quoteButtons.forEach((candidate) => candidate.setAttribute("aria-pressed", String(candidate === button)));
    renderSelection(state.selection || defaultSelection());
  });
});

dom.showAll.addEventListener("click", showFullColorView);
dom.showXray.addEventListener("click", showXrayView);
dom.groupButtons.forEach((button) => {
  button.addEventListener("click", () => showGroupFocus(button.dataset.focusGroup));
});

dom.refresh.addEventListener("click", refresh);
dom.walletSearch.addEventListener("submit", (event) => {
  event.preventDefault();
  findWalletAddress();
});
dom.walletSearchInput.addEventListener("input", () => setWalletSearchFeedback());
dom.detailClose.addEventListener("click", () => {
  scene.clearSelection();
  state.selection = null;
  setVisualModeActive(state.visualMode);
  dom.detailPanel.hidden = true;
});
document.getElementById("zkfol-close").addEventListener("click", () => {
  if (state.selection?.space === "zkfol") {
    scene.clearSelection(); state.selection = null; setVisualModeActive(state.visualMode);
  }
  zkfolDom.detailPanel.hidden = true;
});
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    scene.clearSelection();
    state.selection = null;
    setVisualModeActive(state.visualMode);
    renderSelection();
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const target = event.target;
  if (target instanceof HTMLElement && (
    target.isContentEditable
    || target.matches("input, textarea, select")
  )) return;
  const selection = scene.navigateSelection(event.key === "ArrowLeft" ? -1 : 1);
  if (selection) event.preventDefault();
});

refresh();
