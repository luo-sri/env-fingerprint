/* i18n.js — 界面语言（v2.6 需求10）
 * UI 语言真实生效：切换设置中的「界面语言」后立即翻译整个界面（静态 DOM + 后续动态渲染的节点）。
 * 新环境未单独指定语言时，主进程 ProfileManager 也会跟随 settings.uiLanguage。
 * 以中文原文为 key；非简体语言缺失条目回退英文，再回退中文。
 */
'use strict';

(function (global) {
  const EN = {
    '指纹环境浏览器': 'Fingerprint Env Browser',
    '多环境隔离 · 独立代理 · 独立指纹': 'Isolated profiles · Dedicated proxy · Unique fingerprints',
    '打开 GitHub 仓库': 'Open GitHub repository',
    '当前版本': 'Current version',
    '切换主题': 'Switch theme',
    '设置': 'Settings',
    '最小化': 'Minimize',
    '最大化': 'Maximize',
    '还原': 'Restore',
    '关闭到托盘': 'Close to tray',
    '身份环境': 'Profiles',
    '搜索身份...': 'Search profiles...',
    '🔍 检测 IP': 'Check IP',
    '↻ 刷新': 'Refresh',
    '+ 新建环境': '+ New profile',
    '暂无环境，点击「+ 新建环境」创建': 'No profiles yet. Click "+ New profile" to create one.',
    '机器码': 'Machine ID',
    '时区': 'Timezone',
    'UA': 'UA',
    '代理': 'Proxy',
    '出口IP': 'Egress IP',
    '运行中': 'Running',
    '离线': 'Offline',
    '启动': 'Launch',
    '换IP': 'Change IP',
    '换环境': 'Switch env',
    '详情': 'Details',
    '删除': 'Delete',
    '← 返回': 'Back',
    '▶ 启动环境': 'Launch',
    '🔄 换IP / 选节点': 'Change IP / Node',
    '🔍 指纹检测': 'Fingerprint check',
    '检测中…': 'Checking...',
    '未检测': 'Not checked',
    '直连': 'Direct',
    '待检测': 'Pending',
    '常规': 'General',
    'IP 代理池': 'Proxy Pool',
    '环境浏览器': 'Env Browser',
    '联系客服': 'Support',
    '关于': 'About',
    '主题': 'Theme',
    '跟随系统': 'Follow system',
    '亮色': 'Light',
    '暗色': 'Dark',
    '界面语言': 'Interface language',
    '默认时区': 'Default timezone',
    '代理方式': 'Proxy mode',
    '默认语言': 'Interface language',
    '关闭主窗口时': 'When closing window',
    '每次询问': 'Ask every time',
    '最小化到后台（托盘）': 'Minimize to tray',
    '彻底退出应用': 'Quit application',
    '自动（跟随指纹）': 'Auto (follow fingerprint)',
    '自动（跟随应用界面语言）': 'Auto (follow UI language)',
    '自动（跟随代理）': 'Auto (follow proxy)',
    '取消': 'Cancel',
    '创建': 'Create',
    '关闭': 'Close',
    '保存': 'Save',
    '测试': 'Test',
    '导入': 'Import',
    '解析': 'Parse',
    '粘贴': 'Paste',
    '同步代理': 'Sync proxies',
    '清空代理': 'Clear proxies',
    '清理失效IP': 'Clean failed IPs',
    '测试全部': 'Test all',
    '健康维护': 'Health check',
    '补全地区': 'Tag regions',
    '导入订阅': 'Import subscription',
    '+ 添加': '+ Add',
    '新建环境': 'New profile',
    '环境名称': 'Profile name',
    '配置模板（快速选择时区与语言）': 'Preset (timezone & language)',
    '时区': 'Timezone',
    '语言': 'Language',
    '分组（可选）': 'Group (optional)',
    '备注（可选）': 'Note (optional)',
    '关闭应用': 'Close app',
    '最小化到后台': 'Minimize to background',
    '彻底退出应用': 'Quit app',
    '记住我的选择（之后可在「设置 → 常规 → 关闭主窗口时」修改）': 'Remember my choice (editable in Settings → General)',
    '请选择关闭主窗口后的操作：': 'Choose what happens when closing the main window:',
    '换 IP / 选择节点': 'Change IP / Select node',
    '🎲 随机更换可用 IP': 'Random available IP',
    '选择节点，或让系统随机更换可用 IP': 'Pick a node or let the app switch randomly',
    '为该环境选择节点': 'Select a node for this profile',
    '一键修复运行配置': 'One-click runtime repair',
    '🛠 一键修复': 'One-click repair',
    '联系客服 / 反馈 Bug': 'Support / Report a bug',
    '📋 复制 QQ 号': 'Copy QQ number',
    '卸载本应用': 'Uninstall app',
    '🗑 卸载本应用': 'Uninstall app',
    '同时删除全部个人数据（环境、指纹、订阅、代理池、设置，不可恢复）': 'Also delete all personal data (profiles, fingerprints, subscriptions, proxy pool, settings — irreversible)',
    '关于': 'About',
    '常规设置': 'General',
    '自定义（手动选择时区/语言）': 'Custom (choose timezone/language)',
    '自动（随机指纹）': 'Auto (random fingerprint)',
    '代理方式': 'Proxy mode',
    '直连（不使用代理）': 'Direct (no proxy)',
    'AI 自动选取（从代理池实时验证）': 'AI auto pick (verified from pool)',
    '指定代理池中的代理': 'Pick a proxy from pool',
    '手动填写代理': 'Manual proxy',
    '确认': 'Confirm',
    '确认删除': 'Confirm delete',
    '关闭到托盘': 'Close to tray',
    '添加手动代理': 'Add Manual Proxy',
    '编辑代理': 'Edit Proxy',
    '快捷粘贴识别': 'Quick Paste',
    '识别填入': 'Parse & Fill',
    '协议类型': 'Protocol',
    '名称（可选）': 'Name (optional)',
    '地区（可选）': 'Region (optional)',
    '备注（可选）': 'Note (optional)',
    '用户名（可选）': 'Username (optional)',
    '密码（可选）': 'Password (optional)',
    '参与代理池自动轮询': 'Include in proxy pool rotation',
    '测试连接': 'Test Connection'
  };

  const ZH_TW = {
    '指纹环境浏览器': '指紋環境瀏覽器',
    '多环境隔离 · 独立代理 · 独立指纹': '多環境隔離 · 獨立代理 · 獨立指紋',
    '打开 GitHub 仓库': '開啟 GitHub 儲存庫',
    '当前版本': '目前版本',
    '切换主题': '切換主題',
    '设置': '設定',
    '最小化': '最小化',
    '最大化': '最大化',
    '还原': '還原',
    '关闭到托盘': '關閉至系統匣',
    '身份环境': '身分環境',
    '搜索身份...': '搜尋身分...',
    '检测 IP': '檢測 IP',
    '刷新': '重新整理',
    '+ 新建环境': '+ 新增環境',
    '暂无环境，点击「+ 新建环境」创建': '尚無環境，點擊「+ 新增環境」建立',
    '机器码': '機器碼', '时区': '時區', '代理': '代理', '出口IP': '出口 IP',
    '运行中': '執行中', '离线': '離線', '启动': '啟動', '换IP': '換 IP', '换环境': '換環境', '详情': '詳情', '删除': '刪除',
    '← 返回': '返回', '▶ 启动环境': '啟動環境', '换IP / 选节点': '換 IP / 選節點', '指纹检测': '指紋檢測',
    '检测中…': '檢測中…', '未检测': '未檢測', '直连': '直連', '待检测': '待檢測',
    '常规': '一般', 'IP 代理池': 'IP 代理池', '环境浏览器': '環境瀏覽器', '联系客服': '聯絡客服', '关于': '關於',
    '主题': '主題', '跟随系统': '跟隨系統', '亮色': '亮色', '暗色': '暗色', '界面语言': '介面語言', '默认语言': '介面語言',
    '默认时区': '預設時區', '代理方式': '代理方式', '关闭主窗口时': '關閉主視窗時',
    '每次询问': '每次詢問', '最小化到后台（托盘）': '最小化至背景（系統匣）', '彻底退出应用': '完全結束應用',
    '自动（跟随指纹）': '自動（跟隨指紋）', '自动（跟随应用界面语言）': '自動（跟隨介面語言）', '自动（跟随代理）': '自動（跟隨代理）',
    '取消': '取消', '创建': '建立', '关闭': '關閉', '保存': '儲存', '测试': '測試', '导入': '匯入', '解析': '解析', '粘贴': '貼上',
    '同步代理': '同步代理', '清空代理': '清空代理', '清理失效IP': '清理失效 IP', '测试全部': '測試全部', '健康维护': '健康維護', '补全地区': '補全地區', '导入订阅': '匯入訂閱', '+ 添加': '+ 新增',
    '新建环境': '新增環境', '环境名称': '環境名稱', '配置模板（快速选择时区与语言）': '設定範本（快速選擇時區與語言）', '语言': '語言',
    '分组（可选）': '分組（選填）', '备注（可选）': '備註（選填）',
    '关闭应用': '關閉應用', '最小化到后台': '最小化至背景', '彻底退出应用': '完全結束應用',
    '记住我的选择（之后可在「设置 → 常规 → 关闭主窗口时」修改）': '記住我的選擇（可於「設定 → 一般 → 關閉主視窗時」修改）',
    '请选择关闭主窗口后的操作：': '請選擇關閉主視窗後的操作：',
    '换 IP / 选择节点': '換 IP / 選擇節點', '🎲 随机更换可用 IP': '🎲 隨機更換可用 IP',
    '选择节点，或让系统随机更换可用 IP': '選擇節點，或讓系統隨機更換可用 IP',
    '一键修复运行配置': '一鍵修復執行設定', '🛠 一键修复': '🛠 一鍵修復',
    '联系客服 / 反馈 Bug': '聯絡客服 / 回報 Bug', '📋 复制 QQ 号': '📋 複製 QQ 號',
    '🗑 卸载本应用': '🗑 卸載本應用', '同时删除全部个人数据（环境、指纹、订阅、代理池、设置，不可恢复）': '同時刪除全部個人資料（環境、指紋、訂閱、代理池、設定，無法復原）',
    '确认': '確認', '确认删除': '確認刪除'
  };

  const JA = {
    '指纹环境浏览器': '指紋環境ブラウザ', '设置': '設定', '身份环境': '環境一覧', '搜索身份...': '環境を検索...',
    '检测 IP': 'IP 確認', '刷新': '更新', '+ 新建环境': '+ 新規環境', '启动': '起動', '换IP': 'IP 変更', '换环境': '環境切替', '详情': '詳細', '删除': '削除',
    '常规': '一般', 'IP 代理池': 'IP プロキシプール', '环境浏览器': '環境ブラウザ', '联系客服': 'サポート', '关于': 'このアプリについて',
    '主题': 'テーマ', '跟随系统': 'システムに従う', '亮色': 'ライト', '暗色': 'ダーク', '界面语言': '表示言語', '默认语言': '表示言語',
    '代理方式': 'プロキシ方式', '关闭主窗口时': 'ウィンドウを閉じたとき', '每次询问': '毎回確認', '最小化到后台（托盘）': 'トレイに最小化', '彻底退出应用': 'アプリを終了',
    '取消': 'キャンセル', '创建': '作成', '关闭': '閉じる', '保存': '保存', '测试': 'テスト', '导入': 'インポート', '解析': '解析', '同步代理': 'プロキシ同期', '清空代理': 'プロキシをクリア', '清理失效IP': '無効 IP を整理', '测试全部': 'すべてテスト', '导入订阅': 'サブスクリプションをインポート', '+ 添加': '+ 追加',
    '新建环境': '新規環境', '环境名称': '環境名', '语言': '言語', '机器码': 'マシン ID', '时区': 'タイムゾーン', '代理': 'プロキシ', '出口IP': '出口 IP', '运行中': '実行中', '离线': 'オフライン', '直连': '直接接続', '待检测': '未確認', '未检测': '未確認', '检测中…': '確認中…',
    '关闭应用': 'アプリを閉じる', '最小化到后台': 'バックグラウンドへ最小化', '彻底退出应用': 'アプリを終了', '换 IP / 选择节点': 'IP 変更 / ノード選択', '🎲 随机更换可用 IP': '🎲 利用可能な IP をランダム変更', '一键修复运行配置': '実行設定を一括修復', '🛠 一键修复': '🛠 一括修復', '联系客服 / 反馈 Bug': 'サポート / 不具合報告', '📋 复制 QQ 号': '📋 QQ 番号をコピー', '🗑 卸载本应用': '🗑 アンインストール', '确认': '確認'
  };

  const KO = {
    '指纹环境浏览器': '지문 환경 브라우저', '设置': '설정', '身份环境': '환경 목록', '搜索身份...': '환경 검색...',
    '检测 IP': 'IP 확인', '刷新': '새로고침', '+ 新建环境': '+ 새 환경', '启动': '시작', '换IP': 'IP 변경', '换环境': '환경 전환', '详情': '상세', '删除': '삭제',
    '常规': '일반', 'IP 代理池': 'IP 프록시 풀', '环境浏览器': '환경 브라우저', '联系客服': '고객 지원', '关于': '정보',
    '主题': '테마', '跟随系统': '시스템 설정', '亮色': '라이트', '暗色': '다크', '界面语言': '인터페이스 언어', '默认语言': '인터페이스 언어',
    '代理方式': '프록시 방식', '关闭主窗口时': '창 닫을 때', '每次询问': '매번 묻기', '最小化到后台（托盘）': '트레이로 최소화', '彻底退出应用': '앱 완전 종료',
    '取消': '취소', '创建': '생성', '关闭': '닫기', '保存': '저장', '测试': '테스트', '导入': '가져오기', '解析': '분석', '同步代理': '프록시 동기화', '清空代理': '프록시 비우기', '清理失效IP': '실패 IP 정리', '测试全部': '전체 테스트', '导入订阅': '구독 가져오기', '+ 添加': '+ 추가',
    '新建环境': '새 환경', '环境名称': '환경 이름', '语言': '언어', '机器码': '기기 ID', '时区': '시간대', '代理': '프록시', '出口IP': '출구 IP', '运行中': '실행 중', '离线': '오프라인', '直连': '직접 연결', '待检测': '대기', '未检测': '미검사', '检测中…': '검사 중…',
    '关闭应用': '앱 닫기', '最小化到后台': '백그라운드로 최소화', '彻底退出应用': '앱 완전 종료', '换 IP / 选择节点': 'IP 변경 / 노드 선택', '🎲 随机更换可用 IP': '🎲 사용 가능한 IP 무작위 변경', '一键修复运行配置': '실행 설정 원클릭 복구', '🛠 一键修复': '🛠 원클릭 복구', '联系客服 / 反馈 Bug': '고객 지원 / 버그 신고', '📋 复制 QQ 号': '📋 QQ 번호 복사', '🗑 卸载本应用': '🗑 앱 제거', '确认': '확인'
  };

  const DE = {
    '指纹环境浏览器': 'Fingerprint-Umgebungsbrowser', '设置': 'Einstellungen', '身份环境': 'Umgebungen', '搜索身份...': 'Umgebungen suchen...',
    '检测 IP': 'IP prüfen', '刷新': 'Aktualisieren', '+ 新建环境': '+ Neue Umgebung', '启动': 'Starten', '换IP': 'IP wechseln', '换环境': 'Umgebung wechseln', '详情': 'Details', '删除': 'Löschen',
    '常规': 'Allgemein', 'IP 代理池': 'IP-Proxy-Pool', '环境浏览器': 'Umgebungsbrowser', '联系客服': 'Support', '关于': 'Über',
    '主题': 'Design', '跟随系统': 'System folgen', '亮色': 'Hell', '暗色': 'Dunkel', '界面语言': 'Oberflächensprache', '默认语言': 'Oberflächensprache',
    '代理方式': 'Proxy-Modus', '关闭主窗口时': 'Beim Schließen', '每次询问': 'Jedes Mal fragen', '最小化到后台（托盘）': 'In den Infobereich minimieren', '彻底退出应用': 'Anwendung beenden',
    '取消': 'Abbrechen', '创建': 'Erstellen', '关闭': 'Schließen', '保存': 'Speichern', '测试': 'Testen', '导入': 'Importieren', '解析': 'Analysieren', '同步代理': 'Proxys synchronisieren', '清空代理': 'Proxys leeren', '清理失效IP': 'Fehlerhafte IPs bereinigen', '测试全部': 'Alle testen', '导入订阅': 'Abonnement importieren', '+ 添加': '+ Hinzufügen',
    '新建环境': 'Neue Umgebung', '环境名称': 'Umgebungsname', '语言': 'Sprache', '机器码': 'Geräte-ID', '时区': 'Zeitzone', '代理': 'Proxy', '出口IP': 'Ausgangs-IP', '运行中': 'Läuft', '离线': 'Offline', '直连': 'Direkt', '待检测': 'Ausstehend', '未检测': 'Ungeprüft', '检测中…': 'Prüfung…',
    '关闭应用': 'App schließen', '最小化到后台': 'In den Hintergrund minimieren', '彻底退出应用': 'App beenden', '换 IP / 选择节点': 'IP / Knoten wechseln', '🎲 随机更换可用 IP': '🎲 Zufällige IP wechseln', '一键修复运行配置': 'Laufzeitkonfiguration reparieren', '🛠 一键修复': '🛠 Ein-Klick-Reparatur', '联系客服 / 反馈 Bug': 'Support / Fehler melden', '📋 复制 QQ 号': '📋 QQ-Nummer kopieren', '🗑 卸载本应用': '🗑 App deinstallieren', '确认': 'Bestätigen'
  };

  const FR = {
    '指纹环境浏览器': 'Navigateur d\'empreintes', '设置': 'Paramètres', '身份环境': 'Profils', '搜索身份...': 'Rechercher...',
    '检测 IP': 'Vérifier IP', '刷新': 'Actualiser', '+ 新建环境': '+ Nouveau profil', '启动': 'Lancer', '换IP': 'Changer IP', '换环境': 'Changer profil', '详情': 'Détails', '删除': 'Supprimer',
    '常规': 'Général', 'IP 代理池': 'Pool de proxies', '环境浏览器': 'Navigateur', '联系客服': 'Support', '关于': 'À propos',
    '主题': 'Thème', '跟随系统': 'Suivre le système', '亮色': 'Clair', '暗色': 'Sombre', '界面语言': 'Langue de l\'interface', '默认语言': 'Langue de l\'interface',
    '代理方式': 'Mode proxy', '关闭主窗口时': 'À la fermeture', '每次询问': 'Demander à chaque fois', '最小化到后台（托盘）': 'Réduire dans la barre', '彻底退出应用': 'Quitter l\'application',
    '取消': 'Annuler', '创建': 'Créer', '关闭': 'Fermer', '保存': 'Enregistrer', '测试': 'Tester', '导入': 'Importer', '解析': 'Analyser', '同步代理': 'Synchroniser', '清空代理': 'Vider les proxies', '清理失效IP': 'Nettoyer les IP échouées', '测试全部': 'Tout tester', '导入订阅': 'Importer un abonnement', '+ 添加': '+ Ajouter',
    '新建环境': 'Nouveau profil', '语言': 'Langue', '机器码': 'ID machine', '时区': 'Fuseau horaire', '代理': 'Proxy', '出口IP': 'IP sortante', '运行中': 'En cours', '离线': 'Hors ligne', '直连': 'Direct', '待检测': 'En attente', '未检测': 'Non vérifié', '检测中…': 'Vérification…',
    '关闭应用': 'Fermer l\'application', '最小化到后台': 'Réduire en arrière-plan', '彻底退出应用': 'Quitter', '换 IP / 选择节点': 'Changer IP / Nœud', '🎲 随机更换可用 IP': '🎲 IP aléatoire', '一键修复运行配置': 'Réparer la configuration', '🛠 一键修复': '🛠 Réparation', '联系客服 / 反馈 Bug': 'Support / Signaler un bug', '📋 复制 QQ 号': '📋 Copier QQ', '🗑 卸载本应用': '🗑 Désinstaller', '确认': 'Confirmer'
  };

  const ES = {
    '指纹环境浏览器': 'Navegador de entornos', '设置': 'Configuración', '身份环境': 'Perfiles', '搜索身份...': 'Buscar perfiles...',
    '检测 IP': 'Comprobar IP', '刷新': 'Actualizar', '+ 新建环境': '+ Nuevo perfil', '启动': 'Iniciar', '换IP': 'Cambiar IP', '换环境': 'Cambiar entorno', '详情': 'Detalles', '删除': 'Eliminar',
    '常规': 'General', 'IP 代理池': 'Grupo de proxies', '环境浏览器': 'Navegador', '联系客服': 'Soporte', '关于': 'Acerca de',
    '主题': 'Tema', '跟随系统': 'Seguir sistema', '亮色': 'Claro', '暗色': 'Oscuro', '界面语言': 'Idioma de interfaz', '默认语言': 'Idioma de interfaz',
    '代理方式': 'Modo proxy', '关闭主窗口时': 'Al cerrar ventana', '每次询问': 'Preguntar siempre', '最小化到后台（托盘）': 'Minimizar a bandeja', '彻底退出应用': 'Salir de la aplicación',
    '取消': 'Cancelar', '创建': 'Crear', '关闭': 'Cerrar', '保存': 'Guardar', '测试': 'Probar', '导入': 'Importar', '解析': 'Analizar', '同步代理': 'Sincronizar proxies', '清空代理': 'Vaciar proxies', '清理失效IP': 'Limpiar IP fallidas', '测试全部': 'Probar todo', '导入订阅': 'Importar suscripción', '+ 添加': '+ Añadir',
    '新建环境': 'Nuevo perfil', '语言': 'Idioma', '机器码': 'ID de equipo', '时区': 'Zona horaria', '代理': 'Proxy', '出口IP': 'IP de salida', '运行中': 'Ejecutando', '离线': 'Sin conexión', '直连': 'Directo', '待检测': 'Pendiente', '未检测': 'Sin comprobar', '检测中…': 'Comprobando…',
    '关闭应用': 'Cerrar aplicación', '最小化到后台': 'Minimizar al fondo', '彻底退出应用': 'Salir de la aplicación', '换 IP / 选择节点': 'Cambiar IP / Nodo', '🎲 随机更换可用 IP': '🎲 IP aleatoria', '一键修复运行配置': 'Reparar configuración', '🛠 一键修复': '🛠 Reparar', '联系客服 / 反馈 Bug': 'Soporte / Informar error', '📋 复制 QQ 号': '📋 Copiar QQ', '🗑 卸载本应用': '🗑 Desinstalar', '确认': 'Confirmar'
  };

  const RU = {
    '指纹环境浏览器': 'Браузер окружений', '设置': 'Настройки', '身份环境': 'Профили', '搜索身份...': 'Поиск профилей...',
    '检测 IP': 'Проверить IP', '刷新': 'Обновить', '+ 新建环境': '+ Новый профиль', '启动': 'Запустить', '换IP': 'Сменить IP', '换环境': 'Сменить окружение', '详情': 'Детали', '删除': 'Удалить',
    '常规': 'Общие', 'IP 代理池': 'Пул прокси', '环境浏览器': 'Браузер', '联系客服': 'Поддержка', '关于': 'О программе',
    '主题': 'Тема', '跟随系统': 'Как в системе', '亮色': 'Светлая', '暗色': 'Тёмная', '界面语言': 'Язык интерфейса', '默认语言': 'Язык интерфейса',
    '代理方式': 'Режим прокси', '关闭主窗口时': 'При закрытии окна', '每次询问': 'Спрашивать каждый раз', '最小化到后台（托盘）': 'Свернуть в трей', '彻底退出应用': 'Выйти из приложения',
    '取消': 'Отмена', '创建': 'Создать', '关闭': 'Закрыть', '保存': 'Сохранить', '测试': 'Тест', '导入': 'Импорт', '解析': 'Разобрать', '同步代理': 'Синхронизировать', '清空代理': 'Очистить прокси', '清理失效IP': 'Удалить нерабочие IP', '测试全部': 'Проверить все', '导入订阅': 'Импорт подписки', '+ 添加': '+ Добавить',
    '新建环境': 'Новый профиль', '语言': 'Язык', '机器码': 'ID устройства', '时区': 'Часовой пояс', '代理': 'Прокси', '出口IP': 'Выходной IP', '运行中': 'Работает', '离线': 'Не活跃', '直连': 'Напрямую', '待检测': 'Ожидание', '未检测': 'Не проверено', '检测中…': 'Проверка…',
    '关闭应用': 'Закрыть приложение', '最小化到后台': 'Свернуть в фон', '彻底退出应用': 'Выйти из приложения', '换 IP / 选择节点': 'Сменить IP / Узел', '🎲 随机更换可用 IP': '🎲 Случайный IP', '一键修复运行配置': 'Восстановить конфигурацию', '🛠 一键修复': '🛠 Восстановить', '联系客服 / 反馈 Bug': 'Поддержка / Баг-репорт', '📋 复制 QQ 号': '📋 Копировать QQ', '🗑 卸载本应用': '🗑 Удалить приложение', '确认': 'Подтвердить'
  };

  const DICS = { 'zh-CN': null, 'zh-TW': ZH_TW, 'en-US': EN, 'ja': JA, 'ko': KO, 'de': DE, 'fr': FR, 'es': ES, 'ru': RU };
  let current = 'zh-CN';

  function lookup(text, lang) {
    const t = String(text == null ? '' : text);
    const m = /^(\s*)(.*?)(\s*)$/s.exec(t);
    if (!m || !m[2]) return null;
    const core = m[2];
    const dict = DICS[lang];
    if (!dict) return core;
    if (dict[core] !== undefined) return m[1] + dict[core] + m[3];
    return null;
  }

  function translateNode(node) {
    if (!node || !node.nodeValue) return;
    if (current === 'zh-CN') {
      if (node.__i18nZh !== undefined) { node.nodeValue = node.__i18nZh; node.__i18nZh = undefined; }
      return;
    }
    // 已翻译过的节点：从缓存的中文原文重新翻译（支持来回切换语言）
    if (node.__i18nZh === undefined) node.__i18nZh = node.nodeValue;
    const out = lookup(node.__i18nZh, current);
    if (out !== null) node.nodeValue = out;
    else node.nodeValue = node.__i18nZh;
  }

  function translateAttr(el, name) {
    if (!el || !el.getAttribute) return;
    const val = el.getAttribute(name);
    if (val == null || !val) return;
    const key = '__i18nZh_' + name;
    if (current === 'zh-CN') {
      if (el[key] !== undefined) { el.setAttribute(name, el[key]); el[key] = undefined; }
      return;
    }
    if (el[key] === undefined) el[key] = val;
    const out = lookup(el[key], current);
    if (out !== null) el.setAttribute(name, out);
  }

  function apply(root) {
    const scope = root && root.nodeType === 1 ? root : document.body;
    if (!scope) return;
    try {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
          const p = n.parentElement;
          if (!p) return NodeFilter.FILTER_REJECT;
          const tag = p.tagName;
          if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEXTAREA' || tag === 'OPTION') {
            // option 的文本也可翻译；textarea/script/style 跳过
            if (tag !== 'OPTION') return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      const nodes = [];
      let n;
      while ((n = walker.nextNode())) nodes.push(n);
      nodes.forEach(translateNode);
      const els = scope.querySelectorAll('[placeholder], [title], [aria-label]');
      els.forEach(el => {
        if (el.closest('#app-tooltip')) return;
        translateAttr(el, 'placeholder');
        translateAttr(el, 'title');
        translateAttr(el, 'aria-label');
      });
    } catch (e) {}
  }

  function setLanguage(lang) {
    current = DICS[lang] ? lang : 'zh-CN';
    try { document.documentElement.lang = current === 'zh-CN' ? 'zh-CN' : current; } catch (e) {}
    apply(document.body);
    // 由 index.js 重新渲染动态区域后再调用 I18n.apply(el)
  }

  function t(key, lang) {
    const l = lang || current;
    if (l === 'zh-CN') return key;
    const d = DICS[l] || {};
    return d[key] || (EN[key]) || key;
  }

  function getLanguage() { return current; }

  global.MirageI18n = { setLanguage, apply, t, getLanguage, DICS };
})(window);
