# The browser

With its extension, Touchdown works in your own browser. You give it a task in the side panel, and it opens pages, reads, clicks and types. The tabs that it opens stay in the background, so you can go on with your own work. You see every step and can stop it at any time.

**The tab in front goes along.** If you look at a website when you press Send, the agent gets that tab too: it can read it and work in it while you watch. A line above the box then says "Works here, in this tab". If you do not want that, press the x in this line before you send. **+** has "Hand over this tab" to bring it back. A tab that you have handed over is taken back with the same x.

It is tested with Chrome on a Mac. Edge, Brave, Chromium and Linux should work too, and the set-up knows them, but they are not tested yet.

Some examples: compare the price of a bag in three shops, collect facts from a few websites into a table, fill in a long form from a text that you paste, find out why the sign-up button of your own app does nothing.

## Set it up

1. In a terminal, run `touchdown chrome` and say yes. Or type `/chrome` in Touchdown.
2. Add the extension to your browser. The command shows the link.
3. Click Touchdown's icon in the browser.

You need a [model](models.md). If you use Touchdown in the terminal, its models are there already. If not, add one in the panel: sign in to a provider, paste a key, or give the address of a server on your computer or in your own network. A key is tried first, without a paid request. It goes to Touchdown on your computer, as with `touchdown login`. The extension does not keep it, and no one gets it back out of Touchdown: not the panel, not a website, not a model.

When you update Touchdown with npm, Homebrew, Cargo or the install script, the browser follows by itself within about an hour, as soon as no conversation is open. If npm keeps its programs in an unusual folder, it follows when you next start `touchdown` in a terminal. To have it at once, run `touchdown chrome` and restart the browser. `touchdown doctor` shows whether the connection is in order.

To take it back, run `touchdown chrome remove`, then remove the extension in the browser. The command deletes Touchdown's files for the browser: a copy of the program, the key of the connection, the list of what it did, and the conversations of the panel without a project. The keys of your model providers stay for the terminal, and the command says how to remove them.

## What it may do

Choose the mode in the panel. It works like in the terminal:

- **Auto** goes on by itself. Before a step with consequences, such as deleting something or changing a setting, a second model compares it with your request. If it does not clearly fit, you are asked. You choose this model in the settings of the panel. A small and quick one is enough.
- **Ask** asks before it clicks, types or chooses something on a page, and before each new website. A form that it fills in is one question, with all its fields. After "Yes to all here", it no longer asks about simple steps on that website in this task. It does not ask before it moves the pointer over something harmless, scrolls, or presses keys that only move around, such as Tab and the arrows.
- **Plan** only looks. It does none of what follows.

In Auto, Ask and Full access you are asked before a payment, before an account is closed or deleted, and before something that gives others lasting access, such as signing in to another service with your account or making a key. Passwords, codes and card numbers are yours to type, and a check that you are no robot is yours too: Touchdown waits until you did. It recognises all of these by the words, the fields and the address of a page, so it does not recognise every one.

In Auto, a message that Touchdown recognises goes out without a question only if your request has its words and its recipient. A post needs its words and the name of the place. Otherwise you see it first. This counts for the website of the page and for websites that you named. If the form goes to another website, or the page later takes the words or the recipient there in a form or an address, you are asked first, and the question names that website. If that happens in a part of the page that comes from elsewhere, it can be stopped without a question.

**Full access** in the settings leaves out the questions about messages, posts and other steps with consequences. It stays on until you turn it off. You are still asked before payments, closing an account and lasting access, where Touchdown recognises them. A message is not asked about there, so a message that the page changes while it is sent is not asked about either.

After your yes, Touchdown compares what the page sends with what the question showed. If the page changes a recipient, a text, an amount, an account or a file in that moment, you are asked once more, with one line that says what is different. If it changes again, Touchdown sends nothing. Codes and times may change, as they do on most websites. A yes to a payment, to lasting access or to closing an account is remembered for that website in the tab. If the page later sends a form to the same address or with the same fields, you are asked again.

While a task runs, you can use the tab too. What you send there yourself goes out without a question if you press the button or link that sends it, or Enter in one of its fields. One press is good for one form. If a page sends something after another press, for example on plain words or in another form, it is checked like any other form.

Once Touchdown has typed, chosen or uploaded something in a tab, you are asked before a message, a payment or the like goes out there, also when you press the button yourself. The question shows what goes out. This holds for the whole website and stays with the tab, also in a new conversation, until you close the tab or take it back. A tab that you open yourself from such a page is not watched. After an update of the extension, or if you switch it off and on, it does not know any more where it has written. Searches and other harmless forms go on without it. With full access, messages are not asked about here either.

When a task ends, the agent's tabs are closed, except the last one and any that you are looking at. In a tab that stays, forms that send something are stopped until you press a button or a link in it, or Enter in a field. Searches and other forms that only open an address still work. The tab also opens no address that takes the text of a message to another website, unless you type the address yourself. If a page tries, the panel usually says so. Nobody can ask you any more then, so look at what Touchdown wrote before you send it. On the few pages where the browser keeps extensions out, it cannot notice your press. There, forms go again as soon as you look at the tab.

In the tab it works in, you see a cursor, a soft edge and a small bar with Stop. You can switch this off under Advanced in the settings of the panel.

**Stop** in the panel ends the work at once. A file that the task is still saving is cancelled and removed. Files that are finished and your own downloads stay. Closing the panel does not end the work: the task goes on in its tabs, and the icon shows it.

A page in which the agent works cannot save files by itself: Touchdown cancels them. What you save in tabs of your own is left alone, also from the same website. The panel says which file was cancelled and why. After three from one website it only counts them. If Chrome does not show from which tab a file comes, it mostly counts as yours and is saved. It is cancelled if it may come from a tab that Touchdown cannot watch, or if it comes late after Stop. So a page that you have open in a tab of your own can save files, as it can without Touchdown. Until you allow downloads, which Chrome asks for with the first file that the agent saves, a file that a page makes itself is saved as usual.

## Where pages go

What the agent reads goes to the model that you chose, as everything you ask. The panel names it. Pages can hold private things, so think about which model gets them. The second model, which checks risky steps, gets a part of the page too. Pages stay on your computer only if both models run there, for example in Ollama. For Ollama's cloud models, which run on its servers, the panel says so. Of other programs on your computer, such as LM Studio, Touchdown cannot tell where their models run, and the panel says that too.

TensorFactory keeps chats for 30 days, and some of its models are run by other companies, which may keep what they get or train on it. So all its models get pages only after you agreed to that in this browser profile. You can take that back in the settings, and then it counts from the next request on. A conversation that holds pages can still go on with another model.

- This also counts for the second model, for summaries of long conversations and for pictures.
- If a conversation of a project goes on in another profile or in a terminal, the yes of that profile counts. After a restart, Touchdown does not know any more in which profile a page was read. If you only type `/chrome off`, the yes that you gave before still counts in that conversation.
- A terminal session that read pages, and has no browser connected now, cannot go on with a model that needs this yes. Connect with `/chrome`, or choose another model.
- A picture that you attach in the panel counts as a page. It is not kept on your disk, so a conversation that you open again does not have it any more.
- [Hooks](extending.md#hooks) that you wrote can get words from pages, in conversations with a project.
- If you ask the agent to write something from a page into a file or a note of your project, that is an ordinary file from then on.

Touchdown does not write the text of pages into the conversations that it saves. The answers of the model and its steps are saved, with the text that it typed, and they can repeat words of a page. The extension's [privacy page](chrome-privacy.md) has all of this in short. `touchdown chrome log` shows what was done in the browser: time, website, button, and how many characters were typed, not which ones. This list stays on your computer. Lines older than 30 days are deleted while a browser runs Touchdown.

## After a page was read

Touchdown remembers for the whole conversation which websites were read, also after a summary and after you open it again. `/clear` or a new conversation starts afresh. From the first page on, these rules are stricter:

- Outside the browser, you are asked each time before a command with internet, a web address that neither you nor a web search named, downloading a skill, a tool server, and a plugin that uses the internet. An earlier "always" does not count for them any more. Steps in the browser follow the rules of the mode, as above.
- Your own [hooks](extending.md#hooks) and the rules in your [settings](guide.md) still count, such as a command that is always allowed. If one of them can send something out, a page could try to use it.
- After reading one website, the agent types at most about 2,000 characters on another one, unless you named that one in this conversation. Its short name is enough, such as GitHub. Choices in lists are not counted. If you name only a domain where strangers have sites side by side, such as `github.io`, that does not count as naming one of them. Touchdown's list of these domains is not complete: on one that is missing, a stranger's site can pass for the one that you named.

A file outside the project is given to a website only if you wrote its path yourself or say yes to it, each time.

## Several profiles

Each browser profile has its own mode and switches, the websites you allowed, its conversations without a project, and its yes to a provider. The providers with their keys and the second model are the same for all profiles and for the terminal. If you change them in one place, they change everywhere. Several profiles can work at the same time.

## With a project

A new conversation knows only the browser: no files and no commands. Choose a project folder with **+** if the agent should use both, for example to test your app and repair it. That needs the [sandbox](security.md). On a Mac, the system may ask once whether the browser may open files in a folder on the Desktop, in Documents or in Downloads.

## From a terminal

Turn on "Terminal may use this browser" in the settings of the panel, then type `/chrome` in Touchdown. The browser has to be open: Touchdown does not start it and does not bring it to the front. This conversation can use the browser until you type `/chrome off`. If several profiles are connected, name one: `/chrome Work`. The panel shows the steps and has a Stop button for them. Questions about websites, payments, closing an account and access can be answered only in the browser. This needs the sandbox, too.

## Limits

- It does not open files of your computer, the browser's own pages or its store.
- It cannot run code that a model wrote in a page.
- Before a file of your project is uploaded, Touchdown looks for keys and passwords in it. In a zip it only looks at the names of the files, not into them.
- A page can try to talk the agent into something. The checks above are there for that, but no check is perfect. Do not leave it alone with an account where a mistake would be bad.
- In Auto, a step that looks harmless, such as a link, a search or a button like "Next", is checked by nobody. Steps with consequences that are not on the list of things you are always asked about go to the second model alone: uploading a file of your project, downloading one after the first, deleting single things, changing a setting, opening an address that the agent made up, and writing on one website after reading another. If that model is wrong, you are not asked. Choose one that rather says no. If there is none, or you have not agreed that its provider gets pages, you are asked instead, but with Full access the step goes on without this check. In languages and words it knows badly, the second model can miss a paying choice.
- A form that a page sends after a step of the agent is stopped and checked. The yes can come from you or from the second model. With Full access, only payments, closing an account and lasting access still need yours. A form for a new window is sent in the same tab after the yes, or not at all. Touchdown checks what the agent does, not everything a page does on its own: a page that wants to send something by itself can do so in the background, also what it shows or what was typed into it.
- Some things take Chrome's checks away from a tab, such as open developer tools or a page that contains a part of another extension. Then Touchdown only reads and does simple steps there, the panel says so, and Chrome itself blocks forms in that tab. Around such a moment a hostile page can get one form of its own out, also after "Don't send". Any website could send the same by itself at any time.
- After "Don't send", Touchdown does not send the form. A hostile page can still send what it holds by itself, and Touchdown cannot prevent that.
- Touchdown can only say that something was not sent if it stopped it itself. If a page does nothing after a click, or sends with a script, you only hear that the button was clicked.
- If a page changes a form so much that it cannot be recognised, some time after your yes to a payment, only the second model decides whether you are asked.
- A page can use your press on a button to send something else than you meant. Touchdown then takes it for your wish, unless it has written in that tab. After a task, any button or link that you press in the tab lets its forms go again.
- A page can also send what Touchdown wrote with a script instead of a form. Touchdown does not see that, whoever pressed.
- If a website passes a form on to another website, the first one already has it. Touchdown can only stop it on its way to the second one.
- Opening a link mostly asks nothing, and neither does a form that only opens an address, such as a search. Touchdown asks or checks where it sees that a link pays, gives access or carries a message, and where such a form goes to another website. A website that orders something just because an address was opened is not noticed.
- A button that looks and sounds harmless in every way, and still orders or changes something, is not noticed.
- Before a payment or a message, Touchdown compares the page with what you agreed to, up to the click, and a form once more when it is sent. What a website sends with a script of its own after the click is out of its hands: it can change a number in that moment, send more than one message, or pass one on to another website.
- If you have allowed pop-ups for a website in Chrome, its pages can open a new tab at any time during a task, also with what Touchdown typed or sent there in the address, or send a form in one. Touchdown hears of it only when it has happened. The panel then names the website, and Touchdown does not work in that tab before you say yes to it. This holds only during a task. It does not hear of every such tab, above all after the task has ended, and may then work there in your next task without that question. Close tabs that you did not open if you do not want that.
- A page can take what Touchdown types into one field and put it into another field of the same page. Touchdown stops there when it notices this, but the page has the text already.
- If a page writes a form into an empty new window, Touchdown stops it and cannot send it for you. You have to do that step yourself.
- After a task, Touchdown knows the words of a message in an address only if they stand there as they were written.
- After a task, a form in some frames, or one that goes into a new window, can be stopped without a word in the panel.
- Windows is not supported yet, also not through WSL, because the browser and Touchdown must run on the same system.
