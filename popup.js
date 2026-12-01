(async () => {
  const $ = id => document.getElementById(id);
  const statusCard = $('statusCard');
  const statusLabel = $('statusLabel');
  const statusSub = $('statusSub');
  const botToken = $('botToken');
  const chatId = $('chatId');
  const saveBtn = $('saveBtn');
  const toast = $('toast');

  let toastTimer = null;

  function showToast(msg, type) {
    toast.textContent = msg;
    toast.className = 'toast show ' + (type || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.className = 'toast';
    }, 2200);
  }

  function renderStatus(enabled) {
    const on = !!enabled;
    statusCard.classList.toggle('on', on);
    statusLabel.textContent = on ? 'Включен' : 'Выключен';
    statusSub.textContent = on ? 'Мониторинг активен' : 'Мониторинг неактивен';
  }

  // ---------- load ----------
  const s = await chrome.storage.local.get({
    enabled: false, botToken: '', chatId: ''
  });
  renderStatus(s.enabled);
  botToken.value = s.botToken || '';
  chatId.value = s.chatId || '';

  // ---------- live update: статус меняется из бота ----------
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled) {
      renderStatus(changes.enabled.newValue);
    }
    if (changes.botToken) {
      botToken.value = changes.botToken.newValue || '';
    }
    if (changes.chatId) {
      chatId.value = changes.chatId.newValue || '';
    }
  });

  // ---------- save credentials ----------
  saveBtn.addEventListener('click', async () => {
    const token = botToken.value.trim();
    const chat = chatId.value.trim();
    saveBtn.disabled = true;
    try {
      await chrome.storage.local.set({ botToken: token, chatId: chat });
      showToast('Сохранено', 'ok');
    } catch (e) {
      showToast('Ошибка: ' + (e.message || e), 'err');
    } finally {
      saveBtn.disabled = false;
    }
  });
})();