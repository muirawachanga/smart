import { ApiError, get, post } from "./api.js";
import { loadCart } from "./cart-service.js";
import { formatPrice, orderTrackingUrl, renderOrderItems } from "./components/order-display.js";
import { checkoutFingerprint, createCheckoutToken, FINGERPRINT_KEY, ORDER_KEY, TOKEN_KEY } from "./checkout-recovery.js";
import { displayError } from "./error-messages.js";

const status = document.querySelector("#checkout-status");
const feedback = document.querySelector("#checkout-feedback");
const login = document.querySelector("#checkout-login");
const form = document.querySelector("#checkout-form");
const area = document.querySelector("#checkout-area");
const savedAddress = document.querySelector("#checkout-address");
const savedAddressHelp = document.querySelector("#saved-address-help");
const deliveryAreaHelp = document.querySelector("#delivery-area-help");
const refreshButton = document.querySelector("#refresh-quote");
const submit = document.querySelector("#checkout-submit");
const review = document.querySelector("#checkout-review");
const totals = document.querySelector("#checkout-totals");
const subtotal = document.querySelector("#checkout-subtotal");
const deliveryFee = document.querySelector("#checkout-delivery-fee");
const total = document.querySelector("#checkout-total");
let requestToken = null;
let revision = null;
let quote = null;
let quoteRequest = 0;
let submitting = false;
let uncertain = false;
const cashOnDelivery = form.querySelector('input[name="payment_method"][value="Cash on Delivery"]');

function syncPaymentOptions(currency) {
  if (!cashOnDelivery) return;
  const unavailable = currency !== "KES";
  cashOnDelivery.disabled = unavailable;
  cashOnDelivery.closest("label").hidden = unavailable;
  if (unavailable) form.elements.payment_method.value = "M-Pesa";
}

function goToOrder(orderName) {
  try {
    sessionStorage.setItem(ORDER_KEY, orderName);
  } catch (error) {
    console.error("Could not store the recovered order reference:", error);
  }
  window.location.assign(orderTrackingUrl(orderName));
}

function showCart(checkout) {
  renderOrderItems(review, checkout.cart.items, checkout.cart.currency);
  subtotal.textContent = formatPrice(checkout.cart.total, checkout.cart.currency);
  totals.hidden = false;
  document.dispatchEvent(new CustomEvent("smarto:cart-updated", { detail: checkout.cart.item_count }));
}

function canSubmit(checkout) {
  return checkout.cart.items.length > 0 && checkout.cart.items.every((item) => item.available);
}

async function initialize() {
  try {
    requestToken = sessionStorage.getItem(TOKEN_KEY);
    if (requestToken) {
      uncertain = true;
      const previous = await post("checkout.get_checkout_attempt", { request_token: requestToken });
      if (previous.requires_login) {
        status.textContent = "Sign in with the customer account that submitted this checkout.";
        login.hidden = false;
        return;
      }
      if (previous.order_name) {
        goToOrder(previous.order_name);
        return;
      }
    }
    const initial = await get("checkout.get_checkout");
    if (initial.requires_login) {
      status.textContent = "Sign in with a customer account to continue. Your guest cart will be merged after sign-in.";
      login.hidden = false;
      return;
    }

    const cart = await loadCart();
    const checkout = await get("checkout.get_checkout");
    if (checkout.requires_login) throw new ApiError("Sign in again before checking out.");
    if (cart.removed_products?.length) {
      feedback.textContent = `${cart.removed_products.length} unavailable item(s) were removed from your cart.`;
    }
    revision = checkout.cart_revision;
    syncPaymentOptions(checkout.cart.currency);
    form.elements.customer_name.value = checkout.customer_name || "";
    form.elements.phone.value = checkout.phone || "";
    const addresses = checkout.saved_addresses || [];
    savedAddress.replaceChildren(new Option("Enter a new address", ""));
    for (const entry of addresses) {
      savedAddress.add(new Option(entry.address_label || `${entry.address_line_1}, ${entry.city}`, entry.name));
    }
    function fillSavedAddress() {
      const selected = addresses.find((entry) => entry.name === savedAddress.value);
      for (const field of ["address_line_1", "address_line_2", "city", "region", "postal_code"]) {
        form.elements[field].value = selected ? selected[field] || "" : "";
      }
    }
    savedAddressHelp.textContent = addresses.length
      ? "Choose a saved address to fill the fields below, or enter a different address."
      : "You have no saved addresses. Enter the delivery address below, or add one in My account.";
    savedAddress.addEventListener("change", fillSavedAddress);
    const defaultAddress = addresses.find((entry) => entry.is_default);
    if (defaultAddress) {
      savedAddress.value = defaultAddress.name;
      fillSavedAddress();
    }
    area.replaceChildren(new Option("Select delivery area", ""));
    for (const entry of checkout.delivery_areas) {
      area.add(new Option(`${entry.name} - ${formatPrice(entry.delivery_fee, entry.currency)}`, entry.name));
    }
    area.disabled = !checkout.delivery_areas.length;
    deliveryAreaHelp.textContent = checkout.delivery_areas.length
      ? "Choose the delivery area for this address."
      : `No enabled delivery areas are configured for ${checkout.cart.currency}. Ask the store manager to add or enable a Delivery Area with this currency.`;
    showCart(checkout);
    form.hidden = false;
    status.textContent = !canSubmit(checkout)
      ? "Your cart is empty or contains unavailable products. Return to your cart to make changes."
      : checkout.delivery_areas.length
        ? "Select a delivery area to review your total."
        : `No delivery areas are configured for ${checkout.cart.currency}. Contact the store manager.`;
  } catch (error) {
    status.textContent = "Checkout could not be loaded.";
    feedback.textContent = displayError(error);
  }
}

async function refreshQuote() {
  const request = ++quoteRequest;
  quote = null;
  submit.disabled = true;
  feedback.textContent = "";
  if (!area.value) {
    deliveryFee.textContent = "Select a delivery area";
    total.textContent = "Select a delivery area";
    status.textContent = "Select a delivery area to review your total.";
    return;
  }
  status.textContent = "Loading delivery quote...";
  try {
    const checkout = await get("checkout.get_checkout", { delivery_area: area.value });
    if (request !== quoteRequest) return;
    if (checkout.requires_login) throw new ApiError("Sign in again before checking out.");
    revision = checkout.cart_revision;
    syncPaymentOptions(checkout.cart.currency);
    quote = checkout.delivery_quote;
    showCart(checkout);
    deliveryFee.textContent = formatPrice(checkout.delivery_fee, checkout.currency);
    total.textContent = formatPrice(checkout.total, checkout.currency);
    submit.disabled = !canSubmit(checkout);
    status.textContent = submit.disabled
      ? "Your cart is empty or contains unavailable products."
      : "Review the products, delivery fee and address before placing your order.";
  } catch (error) {
    if (request !== quoteRequest) return;
    deliveryFee.textContent = "Unavailable";
    total.textContent = "Refresh the delivery quote";
    status.textContent = "The delivery quote could not be loaded.";
    feedback.textContent = displayError(error);
  }
}

async function submitOrder(event) {
  event.preventDefault();
  if (submitting || !quote || !form.reportValidity()) return;
  submitting = true;
  submit.disabled = true;
  area.disabled = true;
  refreshButton.disabled = true;
  status.textContent = "Submitting your order...";
  feedback.textContent = "";
  try {
    const values = Object.fromEntries(new FormData(form));
    const submission = {
      ...values,
      delivery_area: area.value,
      cart_revision: revision,
      delivery_quote: quote,
    };
    const fingerprint = await checkoutFingerprint(
      submission, requestToken ? sessionStorage.getItem(FINGERPRINT_KEY) : null,
    );
    // Reuse a pending token only for the same submission after an uncertain response.
    if (requestToken) {
      if (sessionStorage.getItem(FINGERPRINT_KEY) !== fingerprint) {
        throw new ApiError("This pending checkout has different details. Retry the original details or contact the store before placing another order.");
      }
    } else {
      requestToken = createCheckoutToken();
      sessionStorage.setItem(FINGERPRINT_KEY, fingerprint);
      sessionStorage.setItem(TOKEN_KEY, requestToken);
    }
    const result = await post("checkout.create_order", { ...submission, request_token: requestToken });
    goToOrder(result.order.name);
  } catch (error) {
    const rejected = !uncertain && error instanceof ApiError
      && error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status);
    if (rejected) {
      try {
        sessionStorage.removeItem(TOKEN_KEY);
        sessionStorage.removeItem(FINGERPRINT_KEY);
        requestToken = null;
        status.textContent = "The order was rejected. Correct the details and try again.";
      } catch (storageError) {
        uncertain = true;
        status.textContent = "The order was rejected, but checkout recovery state could not be cleared.";
        feedback.textContent = displayError(storageError);
      }
    } else {
      uncertain = Boolean(requestToken);
      status.textContent = "The order result could not be confirmed. Retry the same submission or reload checkout to check it.";
    }
    if (!feedback.textContent) feedback.textContent = displayError(error);
    submit.disabled = false;
  } finally {
    submitting = false;
    area.disabled = false;
    refreshButton.disabled = false;
  }
}

area.addEventListener("change", refreshQuote);
refreshButton.addEventListener("click", refreshQuote);
form.addEventListener("submit", submitOrder);
initialize();
