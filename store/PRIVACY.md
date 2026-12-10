# Privacy policy: Разом (Razom)

_Last updated: 10 December 2026_

Razom is a browser extension that keeps video playback in sync between friends in the same room.
This policy explains what data it handles.

## What is sent to the server

Nothing is sent until you create or join a room. While you are in a room, the extension sends to
the Razom sync server only what sync needs:

- the room code and a random user id the extension generates (not linked to your Google account
  or any other account);
- your display name, if you set one in the settings;
- the address of the page whose video you sync, its player frame and the video file's address
  (with session tokens removed), so the other members open the same video and episode;
- the playback state: playing or paused, position, speed, and where on the video you click when
  you ping it;
- the room password, only when you set it or type it to join.

The extension does not read other tabs, page text or forms, and does not collect your browsing
history.

## How it is stored

Rooms live only in the server's memory and are deleted when the last member leaves. There is no
database. A room password is stored only as a salted hash, never as the password itself. The
server's logs contain room codes and random user ids, but no page addresses, names or passwords.

On your computer, the extension keeps the room code, your random id, display name, settings and
the room's access token in the browser's local extension storage, so it can rejoin after a
restart or a dropped connection. Removing the extension removes them.

## Sharing

Room data is shown only to the other members of the same room. It is not sold, not shared with
third parties and not used for advertising, analytics or any purpose other than syncing
playback. The server runs on Render (render.com), which hosts it; connections are encrypted
(`wss://`).

## Contact

Questions and requests: open an issue at https://github.com/Tarold/razom-watch-party/issues

---

# Політика конфіденційності: Разом

_Оновлено: 10 грудня 2026 року_

Разом — розширення для браузера, яке синхронізує відтворення відео між друзями в одній кімнаті.
Тут пояснено, які дані воно обробляє.

## Що надсилається на сервер

Поки ви не створили кімнату й не увійшли в неї, нічого не надсилається. Коли ви в кімнаті,
розширення надсилає на сервер синхронізації Разом лише те, що потрібно для синхронізації:

- код кімнати і випадковий ідентифікатор, який створює розширення (не пов’язаний із вашим
  обліковим записом Google чи будь-яким іншим);
- ваше ім’я, якщо ви вказали його в налаштуваннях;
- адресу сторінки, відео якої ви синхронізуєте, адресу плеєра й відеофайлу (без токенів сесії),
  щоб інші учасники відкрили те саме відео й ту саму серію;
- стан відтворення: відтворюється чи на паузі, позиція, швидкість, а також місце на відео, де ви
  ставите позначку;
- пароль кімнати, лише коли ви його задаєте або вводите, щоб увійти.

Розширення не читає інших вкладок, тексту сторінок чи форм і не збирає історію переглядів.

## Як це зберігається

Кімнати існують лише в пам’яті сервера і видаляються, коли виходить остання людина. Бази даних
немає. Пароль кімнати зберігається лише як хеш із сіллю, а не сам пароль. У журналах сервера є
коди кімнат і випадкові ідентифікатори, але немає адрес сторінок, імен чи паролів.

На вашому комп’ютері розширення зберігає код кімнати, ваш ідентифікатор, ім’я, налаштування і
токен доступу до кімнати в локальному сховищі розширення браузера, щоб повернутися в кімнату після
перезапуску чи обриву зв’язку. Якщо видалити розширення, ці дані зникнуть.

## Кому передаються дані

Дані кімнати бачать лише інші учасники тієї самої кімнати. Вони не продаються, не передаються
третім особам і не використовуються для реклами, аналітики чи будь-чого, крім синхронізації
відтворення. Сервер розміщено на Render (render.com); з’єднання зашифроване (`wss://`).

## Контакти

Питання та запити: створіть issue на https://github.com/Tarold/razom-watch-party/issues
