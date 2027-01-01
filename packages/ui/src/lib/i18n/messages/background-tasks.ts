import { taskCenterMessages } from './task-center';

const progressCopy = (indexing: string, unavailable: string) => ({
  'backgroundTasks.indexing': indexing,
  'backgroundTasks.progressUnavailable': unavailable,
});

const taskCopy = (title: string, index: string, download: string, empty: string, processed: string, downloaded: string, downloadedUnknownTotal: string) => ({
  'backgroundTasks.title': title,
  'backgroundTasks.index': index,
  'backgroundTasks.download': download,
  'backgroundTasks.empty': empty,
  'backgroundTasks.processed': processed,
  'backgroundTasks.downloaded': downloaded,
  'backgroundTasks.downloadedUnknownTotal': downloadedUnknownTotal,
});

const taskMessages = {
  en: { ...progressCopy('Indexing conversations', 'Refreshing progress'), ...taskCopy('Background tasks', 'Indexing', 'Downloading', 'No background tasks', 'Processed {completed} / {total}', 'Downloaded {completed} / {total} MB', 'Downloaded {completed} MB') },
  'zh-CN': { ...progressCopy('索引对话', '正在重新获取进度'), ...taskCopy('后台任务', '索引', '下载', '暂无后台任务', '已处理 {completed} / {total}', '已下载 {completed} / {total} MB', '已下载 {completed} MB') },
  'zh-TW': { ...progressCopy('索引對話', '正在重新取得進度'), ...taskCopy('背景工作', '索引中', '下載', '目前沒有背景工作', '已處理 {completed} / {total}', '已下載 {completed} / {total} MB', '已下載 {completed} MB') },
  ja: { ...progressCopy('会話を索引化中', '進捗を再取得中'), ...taskCopy('バックグラウンドタスク', '索引作成', 'ダウンロード', '実行中のタスクはありません', '{completed} / {total} 件を処理済み', '{completed} / {total} MB を取得済み', '{completed} MB を取得済み') },
  ko: { ...progressCopy('대화 색인 중', '진행 상황 새로 고치는 중'), ...taskCopy('백그라운드 작업', '색인', '다운로드', '진행 중인 백그라운드 작업 없음', '{completed} / {total} 처리됨', '{completed} / {total} MB 다운로드됨', '{completed} MB 다운로드됨') },
  es: { ...progressCopy('Indexando conversaciones', 'Actualizando progreso'), ...taskCopy('Tareas en segundo plano', 'Indexando', 'Descargando', 'Sin tareas en segundo plano', 'Procesado: {completed} / {total}', 'Descargado: {completed} / {total} MB', 'Descargado: {completed} MB') },
  fr: { ...progressCopy('Indexation des conversations', 'Actualisation de la progression'), ...taskCopy('Tâches en arrière-plan', 'Indexation', 'Téléchargement', 'Aucune tâche en arrière-plan', 'Traités : {completed} / {total}', 'Téléchargés : {completed} / {total} MB', 'Téléchargés : {completed} MB') },
  pl: { ...progressCopy('Indeksowanie rozmów', 'Odświeżanie postępu'), ...taskCopy('Zadania w tle', 'Indeksowanie', 'Pobieranie', 'Brak zadań w tle', 'Przetworzono {completed} / {total}', 'Pobrano {completed} / {total} MB', 'Pobrano {completed} MB') },
  'pt-BR': { ...progressCopy('Indexando conversas', 'Atualizando progresso'), ...taskCopy('Tarefas em segundo plano', 'Indexando', 'Baixando', 'Nenhuma tarefa em segundo plano', 'Processados: {completed} / {total}', 'Baixados: {completed} / {total} MB', 'Baixados: {completed} MB') },
  uk: { ...progressCopy('Індексування розмов', 'Оновлення перебігу'), ...taskCopy('Фонові завдання', 'Індексація', 'Завантаження', 'Немає фонових завдань', 'Оброблено {completed} / {total}', 'Завантажено {completed} / {total} MB', 'Завантажено {completed} MB') },
};

const recoveryCopy = (resume: string, resuming: string, failed: string, index: string, download: string, changed: string, count: string) => ({
  'backgroundTasks.resume': resume,
  'backgroundTasks.resuming': resuming,
  'backgroundTasks.resumeFailed': failed,
  'backgroundTasks.indexFailed': index,
  'backgroundTasks.downloadFailed': download,
  'backgroundTasks.updateChanged': changed,
  'backgroundTasks.failedCount': count,
});

const recoveryMessages = {
  en: recoveryCopy('Continue', 'Continuing…', 'Could not continue. Successful results are kept; try again.', 'Indexing incomplete', 'Update interrupted', 'The original update is no longer available. Check updates before starting a new version.', 'Failed: {count}'),
  'zh-CN': recoveryCopy('继续', '正在继续…', '继续失败，成功结果已保留，请重试。', '索引未完成', '更新已中断', '原更新版本已不可用，请检查更新后再选择新版本。', '失败项：{count}'),
  'zh-TW': recoveryCopy('繼續', '正在繼續…', '繼續失敗，成功結果已保留，請重試。', '索引未完成', '更新已中斷', '原更新版本已無法使用，請檢查更新後再選擇新版本。', '失敗項目：{count}'),
  ja: recoveryCopy('続行', '続行中…', '続行できませんでした。成功した結果は保持されています。再試行してください。', '索引作成は未完了', '更新は中断されました', '元の更新は利用できません。更新を確認して新しいバージョンを選択してください。', '失敗：{count}'),
  ko: recoveryCopy('계속', '계속하는 중…', '계속하지 못했습니다. 성공한 결과는 유지됩니다. 다시 시도하세요.', '색인 미완료', '업데이트 중단됨', '원래 업데이트를 사용할 수 없습니다. 업데이트를 확인한 후 새 버전을 선택하세요.', '실패: {count}'),
  es: recoveryCopy('Continuar', 'Continuando…', 'No se pudo continuar. Se conservan los resultados correctos; reinténtalo.', 'Indexación incompleta', 'Actualización interrumpida', 'La actualización original ya no está disponible. Busca actualizaciones antes de elegir otra versión.', 'Fallos: {count}'),
  fr: recoveryCopy('Continuer', 'Reprise…', 'Reprise impossible. Les résultats réussis sont conservés ; réessayez.', 'Indexation incomplète', 'Mise à jour interrompue', 'La mise à jour d’origine n’est plus disponible. Vérifiez les mises à jour avant de choisir une autre version.', 'Échecs : {count}'),
  pl: recoveryCopy('Kontynuuj', 'Wznawianie…', 'Nie udało się wznowić. Udane wyniki zachowano; spróbuj ponownie.', 'Indeksowanie nieukończone', 'Aktualizacja przerwana', 'Pierwotna aktualizacja jest niedostępna. Sprawdź aktualizacje przed wybraniem innej wersji.', 'Błędy: {count}'),
  'pt-BR': recoveryCopy('Continuar', 'Continuando…', 'Não foi possível continuar. Os resultados bem-sucedidos foram mantidos; tente novamente.', 'Indexação incompleta', 'Atualização interrompida', 'A atualização original não está mais disponível. Verifique as atualizações antes de escolher outra versão.', 'Falhas: {count}'),
  uk: recoveryCopy('Продовжити', 'Відновлення…', 'Не вдалося продовжити. Успішні результати збережено; спробуйте ще раз.', 'Індексування не завершено', 'Оновлення перервано', 'Початкове оновлення більше недоступне. Перевірте оновлення, перш ніж вибирати іншу версію.', 'Помилки: {count}'),
};

const dismissCopy = (dismiss: string, removing: string, failed: string) => ({
  'backgroundTasks.dismiss': dismiss,
  'backgroundTasks.removing': removing,
  'backgroundTasks.dismissFailed': failed,
});
const dismissalMessages = {
  en: dismissCopy('Remove', 'Removing…', 'Could not remove this record. Try again.'),
  'zh-CN': dismissCopy('移除', '正在移除…', '移除记录失败，请重试。'),
  'zh-TW': dismissCopy('移除', '正在移除…', '移除紀錄失敗，請重試。'),
  ja: dismissCopy('削除', '削除中…', '記録を削除できませんでした。再試行してください。'),
  ko: dismissCopy('제거', '제거 중…', '기록을 제거하지 못했습니다. 다시 시도하세요.'),
  es: dismissCopy('Quitar', 'Quitando…', 'No se pudo quitar el registro. Reinténtalo.'),
  fr: dismissCopy('Retirer', 'Suppression…', 'Impossible de retirer cette entrée. Réessayez.'),
  pl: dismissCopy('Usuń', 'Usuwanie…', 'Nie udało się usunąć wpisu. Spróbuj ponownie.'),
  'pt-BR': dismissCopy('Remover', 'Removendo…', 'Não foi possível remover o registro. Tente novamente.'),
  uk: dismissCopy('Прибрати', 'Видалення…', 'Не вдалося прибрати запис. Спробуйте ще раз.'),
};

const remoteUpdateCopy = (label: string, running: string, failed: string, toast: string, retry: string, retrying: string) => ({
  'backgroundTasks.remoteUpdate': label,
  'backgroundTasks.remoteUpdateRunning': running,
  'backgroundTasks.remoteUpdateFailed': failed,
  'backgroundTasks.remoteUpdateFailedToast': toast,
  'backgroundTasks.retry': retry,
  'backgroundTasks.retrying': retrying,
});
const remoteUpdateMessages = {
  en: remoteUpdateCopy('Remote update', 'Updating {from} → {to}', 'Update to {to} failed; {from} keeps running', 'Remote machine update to {to} failed', 'Retry', 'Retrying…'),
  'zh-CN': remoteUpdateCopy('远程更新', '正在从 {from} 更新到 {to}', '更新到 {to} 失败，{from} 继续运行', '远程机器更新到 {to} 失败', '重试', '正在重试…'),
  'zh-TW': remoteUpdateCopy('遠端更新', '正在從 {from} 更新至 {to}', '更新至 {to} 失敗，{from} 繼續執行', '遠端機器更新至 {to} 失敗', '重試', '正在重試…'),
  ja: remoteUpdateCopy('リモート更新', '{from} から {to} に更新中', '{to} への更新に失敗しました。{from} は引き続き動作しています', 'リモートマシンの {to} への更新に失敗しました', '再試行', '再試行中…'),
  ko: remoteUpdateCopy('원격 업데이트', '{from}에서 {to}(으)로 업데이트하는 중', '{to} 업데이트에 실패했습니다. {from}이(가) 계속 실행됩니다', '원격 머신을 {to}(으)로 업데이트하지 못했습니다', '다시 시도', '다시 시도하는 중…'),
  es: remoteUpdateCopy('Actualización remota', 'Actualizando de {from} a {to}', 'Falló la actualización a {to}; {from} sigue en ejecución', 'Falló la actualización de la máquina remota a {to}', 'Reintentar', 'Reintentando…'),
  fr: remoteUpdateCopy('Mise à jour distante', 'Mise à jour de {from} vers {to}', 'Échec de la mise à jour vers {to} ; {from} reste actif', 'Échec de la mise à jour de la machine distante vers {to}', 'Réessayer', 'Nouvelle tentative…'),
  pl: remoteUpdateCopy('Aktualizacja zdalna', 'Aktualizowanie z {from} do {to}', 'Aktualizacja do {to} nie powiodła się; {from} nadal działa', 'Nie udało się zaktualizować zdalnej maszyny do {to}', 'Ponów', 'Ponawianie…'),
  'pt-BR': remoteUpdateCopy('Atualização remota', 'Atualizando de {from} para {to}', 'Falha ao atualizar para {to}; {from} continua em execução', 'Falha ao atualizar a máquina remota para {to}', 'Tentar novamente', 'Tentando novamente…'),
  uk: remoteUpdateCopy('Віддалене оновлення', 'Оновлення з {from} до {to}', 'Не вдалося оновити до {to}; {from} продовжує працювати', 'Не вдалося оновити віддалену машину до {to}', 'Повторити', 'Повторна спроба…'),
};

export const backgroundTaskMessages = {
  en: { ...taskMessages.en, ...recoveryMessages.en, ...remoteUpdateMessages.en, ...dismissalMessages.en, ...taskCenterMessages.en },
  'zh-CN': { ...taskMessages['zh-CN'], ...recoveryMessages['zh-CN'], ...remoteUpdateMessages['zh-CN'], ...dismissalMessages['zh-CN'], ...taskCenterMessages['zh-CN'] },
  'zh-TW': { ...taskMessages['zh-TW'], ...recoveryMessages['zh-TW'], ...remoteUpdateMessages['zh-TW'], ...dismissalMessages['zh-TW'], ...taskCenterMessages['zh-TW'] },
  ja: { ...taskMessages.ja, ...recoveryMessages.ja, ...remoteUpdateMessages.ja, ...dismissalMessages.ja, ...taskCenterMessages.ja },
  ko: { ...taskMessages.ko, ...recoveryMessages.ko, ...remoteUpdateMessages.ko, ...dismissalMessages.ko, ...taskCenterMessages.ko },
  es: { ...taskMessages.es, ...recoveryMessages.es, ...remoteUpdateMessages.es, ...dismissalMessages.es, ...taskCenterMessages.es },
  fr: { ...taskMessages.fr, ...recoveryMessages.fr, ...remoteUpdateMessages.fr, ...dismissalMessages.fr, ...taskCenterMessages.fr },
  pl: { ...taskMessages.pl, ...recoveryMessages.pl, ...remoteUpdateMessages.pl, ...dismissalMessages.pl, ...taskCenterMessages.pl },
  'pt-BR': { ...taskMessages['pt-BR'], ...recoveryMessages['pt-BR'], ...remoteUpdateMessages['pt-BR'], ...dismissalMessages['pt-BR'], ...taskCenterMessages['pt-BR'] },
  uk: { ...taskMessages.uk, ...recoveryMessages.uk, ...remoteUpdateMessages.uk, ...dismissalMessages.uk, ...taskCenterMessages.uk },
};
