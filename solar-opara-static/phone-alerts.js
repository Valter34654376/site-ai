export async function bindPhoneAlerts(card, api) {
  let setup;
  try {
    setup = await api("push");
  } catch {
    return;
  }
  if (!card.isConnected || !setup.publicKey) return;
  const hint = card.querySelector("[data-phone-status]");
  const activate = card.querySelector("[data-phone-activate]");
  const sendTest = card.querySelector("[data-phone-test]");
  const deactivate = card.querySelector("[data-phone-deactivate]");
  card.hidden = false;

  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  const appleMobile = /iPhone|iPod|iPad/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (appleMobile && !standalone) {
    hint.textContent = "No Safari, toque em Compartilhar → Adicionar à Tela de Início. Abra o Solar Opará pelo novo ícone para ativar.";
    return;
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    hint.textContent = "Abra o painel em um navegador que aceite notificações push.";
    return;
  }

  let subscription;
  const showState = (message = "") => {
    const active = Boolean(subscription && Notification.permission === "granted");
    hint.textContent = message || (active ? "Ativo neste aparelho. Os avisos podem aparecer com o painel fechado."
      : "Ative para receber um alerta de contrato, pagamento ou aprovação neste aparelho.");
    activate.hidden = active;
    sendTest.hidden = deactivate.hidden = !active;
  };

  const saved = (await navigator.serviceWorker.getRegistration("/"))?.active;
  if (saved && new URL(saved.scriptURL).pathname === "/solar-alertas-sw.js") {
    subscription = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
    if (subscription && Notification.permission === "granted") {
      try {
        await api("push-subscribe", subscription.toJSON());
      } catch {
        subscription = null;
      }
    }
  }
  showState();

  activate.onclick = async () => {
    activate.disabled = true;
    try {
      if (await Notification.requestPermission() !== "granted") {
        showState("Permita as notificações deste site nas configurações do navegador.");
        return;
      }
      await navigator.serviceWorker.register("/solar-alertas-sw.js", { updateViaCache: "none" });
      const registration = await navigator.serviceWorker.ready;
      let selected = await registration.pushManager.getSubscription();
      if (!selected) selected = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: Uint8Array.from(atob(setup.publicKey.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0)),
      });
      await api("push-subscribe", selected.toJSON());
      subscription = selected;
      showState("Alertas ativados neste aparelho.");
    } catch (error) {
      showState(error.message || "Não foi possível ativar os alertas.");
    } finally {
      activate.disabled = false;
    }
  };

  sendTest.onclick = async () => {
    if (!subscription) return;
    sendTest.disabled = true;
    try {
      await api("push-test", { endpoint: subscription.endpoint });
      showState("Teste enviado ao serviço de notificações. Confira o alerta no aparelho.");
    } catch (error) {
      if (error.status === 409) {
        await subscription?.unsubscribe().catch(() => {});
        subscription = null;
      }
      showState(error.message);
    } finally {
      sendTest.disabled = false;
    }
  };

  deactivate.onclick = async () => {
    if (!subscription) return;
    deactivate.disabled = true;
    try {
      await api("push-unsubscribe", { endpoint: subscription.endpoint });
      const previous = subscription;
      subscription = null;
      await previous.unsubscribe().catch(() => {});
      showState("Alertas desativados neste aparelho.");
    } catch (error) {
      showState(error.message);
    } finally {
      deactivate.disabled = false;
    }
  };
}
