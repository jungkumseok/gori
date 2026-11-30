"""The Python client against an agent that uses the JavaScript client."""

import asyncio

import gori

from harness import NODE, TESTS, GoriTestCase, certs, until


class InteropTest(GoriTestCase):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.peer = await asyncio.create_subprocess_exec(
            NODE, str(TESTS / "js_peer.js"), self.server.url, str(certs()), "bob",
            stdout=asyncio.subprocess.PIPE,
        )  # fmt: skip
        assert self.peer.stdout
        line = await asyncio.wait_for(self.peer.stdout.readline(), 10)
        self.assertEqual(line.decode().strip(), "ready")
        self.alice = await self.connect("alice")

    async def asyncTearDown(self) -> None:
        self.peer.terminate()
        await self.peer.wait()
        await super().asyncTearDown()

    async def test_python_calls_javascript(self) -> None:
        progress: list[object] = []
        reply = await self.alice.request("bob", "shout", "hello", on_progress=lambda chunk, header: progress.append(chunk))
        self.assertEqual((reply, progress), ("HELLO", ["shouting"]))

    async def test_javascript_validation_and_errors(self) -> None:
        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "shout", "")
        self.assertEqual((caught.exception.code, caught.exception.details), ("INVALID_INPUT", ["$: must have at least 1 characters"]))
        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "fail")
        self.assertEqual((caught.exception.code, caught.exception.message, caught.exception.details), ("JS_FAILURE", "it broke", {"at": "js"}))

    async def test_javascript_calls_python(self) -> None:
        seen: list[dict] = []

        @self.alice.handle("double", input={"type": "number"})
        async def double(value, ctx):
            seen.append(ctx.header)
            return value * 2

        outer = asyncio.ensure_future(self.alice.request("bob", "relay", {"target": "alice", "value": 21}, timeout=5))
        self.assertEqual(await outer, {"reply": 42, "deadline": True})
        self.assertEqual(seen[0]["hops"], 1)  # the JavaScript handler continued alice's trace
        self.assertEqual(seen[0]["from"]["name"], "bob")
        self.assertLessEqual(seen[0]["timeout"], 5000)

    async def test_cancel_reaches_javascript(self) -> None:
        cancelled: list[object] = []
        await self.alice.subscribe("js.cancelled", lambda body, header: cancelled.append(body))
        # Cancelling the awaiting task sends a cancel; the handler's own deadline is far away.
        task = asyncio.ensure_future(self.alice.request("bob", "wait", timeout=30))
        await asyncio.sleep(0.2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await until(lambda: cancelled)
        self.assertEqual(cancelled, ["CANCELLED"])
        # A timeout also stops the handler, through its deadline or the cancel, whichever is first.
        with self.assertRaises(gori.TimeoutError):
            await self.alice.request("bob", "wait", timeout=0.3)
        await until(lambda: len(cancelled) == 2)
        self.assertIn(cancelled[1], ("CANCELLED", "TIMEOUT"))

    async def test_events_and_direct_messages(self) -> None:
        events: list[object] = []
        await self.alice.subscribe("js.events", lambda body, header: events.append(body))
        replies: list[object] = []
        await self.alice.subscribe(self.alice.inbox, lambda body, header: replies.append(body))
        await self.alice.publish("py.events", {"n": 1})
        await self.alice.send("bob", "ping")
        await until(lambda: events and replies)
        self.assertEqual(events, [{"body": {"n": 1}, "from": "alice"}])
        self.assertEqual(replies, [{"echo": "ping"}])

    async def test_discovery_of_a_javascript_agent(self) -> None:
        bob = next(agent for agent in await self.alice.agents() if agent["name"] == "bob")
        self.assertEqual(bob["description"], "JavaScript peer")
        shout = next(method for method in bob["methods"] if method["name"] == "shout")
        self.assertEqual(shout["input"], {"type": "string", "minLength": 1})
