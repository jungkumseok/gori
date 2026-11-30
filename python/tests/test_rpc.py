import asyncio

import gori

from harness import GoriTestCase, until

DRAFT_INPUT = {
    "type": "object",
    "properties": {"topic": {"type": "string"}, "words": {"type": "integer", "minimum": 5}},
    "required": ["topic"],
}


class RpcTest(GoriTestCase):
    async def asyncSetUp(self) -> None:
        await super().asyncSetUp()
        self.alice = await self.connect("alice")
        self.bob = await self.connect("bob", description="Writes things")

    async def test_request_with_progress(self) -> None:
        @self.bob.handle("draft", description="Write a note", input=DRAFT_INPUT)
        async def draft(body, ctx: gori.RequestContext):
            await ctx.progress(f"thinking about {body['topic']}")
            return {"text": f"note for {ctx.caller['name']}", "method": ctx.method}

        progress: list[object] = []
        reply = await self.alice.request("bob", "draft", {"topic": "pub/sub"}, on_progress=lambda chunk, header: progress.append(chunk))
        self.assertEqual(reply, {"text": "note for alice", "method": "draft"})
        self.assertEqual(progress, ["thinking about pub/sub"])

    async def test_sync_handler(self) -> None:
        self.bob.handle("add", lambda body, ctx: body["a"] + body["b"])
        self.assertEqual(await self.alice.request("bob", "add", {"a": 2, "b": 3}), 5)

    async def test_stream(self) -> None:
        @self.bob.handle("count")
        async def count(body, ctx):
            for i in range(3):
                await ctx.progress(i)
            return "done"

        async with self.alice.stream("bob", "count") as call:
            chunks = [chunk async for chunk in call]
            self.assertEqual(await call.result(), "done")
        self.assertEqual(chunks, [0, 1, 2])

    async def test_leaving_a_stream_cancels(self) -> None:
        cancelled = asyncio.Event()

        @self.bob.handle("forever")
        async def forever(body, ctx):
            try:
                while True:
                    await ctx.progress("tick")
                    await asyncio.sleep(0.01)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        async with self.alice.stream("bob", "forever") as call:
            async for _ in call:
                break
        await asyncio.wait_for(cancelled.wait(), 5)

    async def test_errors(self) -> None:
        @self.bob.handle("draft", input=DRAFT_INPUT)
        async def draft(body, ctx):
            if body["topic"] == "busy":
                raise gori.GoriError("try later", "BUSY", details={"retry": 5})
            raise KeyError("boom")

        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "draft", {"topic": 42, "words": 2})
        self.assertEqual(caught.exception.code, "INVALID_INPUT")
        self.assertEqual(caught.exception.details, ["$.topic: must be string", "$.words: must be >= 5"])
        self.assertEqual(caught.exception.method, "draft")

        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "draft", {"topic": "busy"})
        self.assertEqual((caught.exception.code, caught.exception.details), ("BUSY", {"retry": 5}))

        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "draft", {"topic": "x"})
        self.assertEqual(caught.exception.code, "HANDLER_ERROR")

        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "nope")
        self.assertEqual(caught.exception.code, "METHOD_NOT_FOUND")

        with self.assertRaises(gori.UnreachableError):
            await self.alice.request("nobody", "x")

    async def test_reply_that_is_not_json(self) -> None:
        self.bob.handle("bad", lambda body, ctx: {1, 2})
        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "bad")
        self.assertEqual(caught.exception.code, "HANDLER_ERROR")

    async def test_timeout_cancels_the_handler(self) -> None:
        started, cancelled = asyncio.Event(), asyncio.Event()

        @self.bob.handle("slow")
        async def slow(body, ctx):
            started.set()
            self.assertLessEqual(ctx.remaining, 0.2)
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        with self.assertRaises(gori.TimeoutError):
            await self.alice.request("bob", "slow", timeout=0.2)
        self.assertTrue(started.is_set())
        await asyncio.wait_for(cancelled.wait(), 5)

    async def test_cancelling_the_caller_cancels_the_handler(self) -> None:
        started, cancelled = asyncio.Event(), asyncio.Event()

        @self.bob.handle("slow")
        async def slow(body, ctx):
            started.set()
            try:
                await asyncio.sleep(10)
            except asyncio.CancelledError:
                cancelled.set()
                raise

        task = asyncio.ensure_future(self.alice.request("bob", "slow"))
        await asyncio.wait_for(started.wait(), 5)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        await asyncio.wait_for(cancelled.wait(), 5)

    async def test_nested_calls_continue_the_trace(self) -> None:
        carol = await self.connect("carol")
        seen: dict[str, object] = {}

        @carol.handle("inner")
        async def inner(body, ctx):
            seen["header"] = ctx.header
            seen["remaining"] = ctx.remaining
            return "inner done"

        @self.bob.handle("outer")
        async def outer(body, ctx):
            seen["outer"] = ctx.header
            return await self.bob.request("carol", "inner", timeout=60)

        self.assertEqual(await self.alice.request("bob", "outer", timeout=2), "inner done")
        outer_header, inner_header = seen["outer"], seen["header"]
        self.assertEqual(inner_header["traceId"], outer_header["traceId"])
        self.assertEqual(inner_header["parentId"], outer_header["id"])
        self.assertEqual(inner_header["hops"], 1)
        self.assertLessEqual(seen["remaining"], 2)  # capped at the outer request's deadline

    async def test_hop_limit(self) -> None:
        # bob and carol call each other until the server stops them.
        carol = await self.connect("carol")
        self.bob.handle("ping", lambda body, ctx: self.bob.request("carol", "ping"))
        carol.handle("ping", lambda body, ctx: carol.request("bob", "ping"))
        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("bob", "ping")
        self.assertEqual(caught.exception.code, "HOP_LIMIT")

    async def test_discovery(self) -> None:
        self.bob.handle("draft", lambda body, ctx: None, description="Write a note", input=DRAFT_INPUT)
        self.bob.handle("other", lambda body, ctx: None)

        async def bob_methods():
            agents = {agent["name"]: agent for agent in await self.alice.agents()}
            return [m["name"] for m in agents["bob"]["methods"]], agents

        for _ in range(100):
            names, agents = await bob_methods()
            if names == ["draft", "other"]:
                break
            await asyncio.sleep(0.02)
        self.assertEqual(names, ["draft", "other"])
        self.assertEqual(agents["bob"]["description"], "Writes things")
        self.assertEqual(agents["bob"]["methods"][0], {"name": "draft", "description": "Write a note", "input": DRAFT_INPUT})
        self.assertEqual(agents["carol"], {"id": agents["carol"]["id"], "name": "carol", "online": False, "methods": []})

        self.bob.unhandle("other")
        for _ in range(100):
            names, _ = await bob_methods()
            if names == ["draft"]:
                break
            await asyncio.sleep(0.02)
        self.assertEqual(names, ["draft"])

    async def test_duplicate_handler(self) -> None:
        self.bob.handle("x", lambda body, ctx: None)
        with self.assertRaises(ValueError):
            self.bob.handle("x", lambda body, ctx: None)

    async def test_forbidden(self) -> None:
        await self.cli("allow", "bob", "from", "carol")
        await self.server.reload()
        with self.assertRaises(gori.ForbiddenError):
            await self.alice.request("bob", "draft")

    async def test_rate_limit(self) -> None:
        await self.cli("limit", "alice", "--rate", "1", "--burst", "2")
        await self.server.reload()
        self.bob.handle("x", lambda body, ctx: "ok")
        await self.alice.request("bob", "x")
        await self.alice.request("bob", "x")
        with self.assertRaises(gori.LimitError) as caught:
            await self.alice.request("bob", "x")
        self.assertEqual(caught.exception.code, "RATE_LIMITED")

    async def test_admin(self) -> None:
        await self.cli("admin", "grant", "alice")
        await self.server.reload()
        agents = await self.alice.agents()
        self.assertEqual(agents[0]["name"], "gori")
        listed = await self.alice.request("gori", "list")
        self.assertEqual(sorted(agent["name"] for agent in listed), ["alice", "bob", "carol"])
        with self.assertRaises(gori.RemoteError) as caught:
            await self.alice.request("gori", "show", {"agent": "nobody"})
        self.assertEqual(caught.exception.code, "NOT_FOUND")
        with self.assertRaises(gori.ForbiddenError):
            await self.bob.request("gori", "list")

    async def test_close_fails_pending_requests(self) -> None:
        self.bob.handle("slow", lambda body, ctx: asyncio.sleep(10))
        task = asyncio.ensure_future(self.alice.request("bob", "slow"))
        await asyncio.sleep(0.1)
        await self.alice.close()
        with self.assertRaises(gori.ConnectionClosedError):
            await task
